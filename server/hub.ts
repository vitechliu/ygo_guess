import {chatKey, createChatAdapter, type ChatState, type Delivery} from './chat-adapter.js';
import { randomInt } from 'node:crypto';
import { WebSocket } from 'ws';
import { z } from 'zod';
import type { Command, Session, RoomState, ServerMessage, AdminRoom, Card, DrawingStroke } from '../shared/types.js';
import type { Store, Audit } from './store.js';
import type { CardProvider } from './cards.js';
import { ITEM_CARDS } from '../shared/item-cards.js';
import { DRAGONMAID_IDS } from '../shared/dragonmaids.js';
import * as E from './engine.js';
import { gameEvents, type OpsReporter } from './ops-log.js';

const base={id:z.string().min(1).max(80)};
const ROOM_IDLE_MS=3*60*60*1000;
const ROOM_CLEANUP_INTERVAL_MS=60*60*1000;
function lastActivity(room:RoomState){
  return room.lastActivityAt??Math.max(room.createdAt,...room.processed.map(p=>p.at),...room.chat.filter(m=>!m.system).map(m=>m.time));
}
const code=z.string().regex(/^[A-Z2-9]{6}$/), playerId=z.string().max(64), turnId=z.string().uuid();
const settings=z.object({mode:z.enum(['custom','random']),attempts:z.number().int().min(1).max(10),textMode:z.boolean().optional(),itemCards:z.boolean().default(true),initialDrawing:z.boolean().default(false)});
const debugCardId=z.custom<keyof typeof ITEM_CARDS>(value=>typeof value==='string'&&Object.hasOwn(ITEM_CARDS,value));
const schemas=[
  z.object({...base,type:z.literal('create'),settings}),
  z.object({...base,type:z.literal('update-settings'),settings}),
  z.object({...base,type:z.literal('join'),code}),
  z.object({...base,type:z.literal('ready'),ready:z.boolean()}),
  ...(['start','next','leave','admin-list','shuffle'] as const).map(type=>z.object({...base,type:z.literal(type)})),
  z.object({...base,type:z.literal('set-concept'),text:z.string(),setupId:z.string().uuid()}),
  z.object({...base,type:z.literal('guess-concept'),text:z.string(),turnId}),
  z.object({...base,type:z.literal('vote'),choice:z.enum(['correct','close','wrong']),turnId}),
  z.object({...base,type:z.literal('end-vote'),turnId}),
  z.object({...base,type:z.literal('set-card'),cardId:z.number().int().positive().max(9999999999),setupId:z.string().uuid()}),
  z.object({...base,type:z.literal('guess'),cardId:z.number().int().positive().max(9999999999),turnId}),
  z.object({...base,type:z.literal('use-item-card'),instanceId:z.string().uuid(),turnId,targetPlayerId:playerId.optional()}),
  z.object({...base,type:z.literal('drawing-close'),drawingId:z.string().uuid()}),
  z.object({...base,type:z.literal('drawing-stroke'),drawingId:z.string().uuid(),continuation:z.boolean(),points:z.array(z.tuple([z.number().int().min(0).max(800),z.number().int().min(0).max(500)])).min(1).max(48)}),
  z.object({...base,type:z.literal('give-up'),turnId}),
  z.object({...base,type:z.literal('skip'),turnId}),
  z.object({...base,type:z.literal('kick'),playerId}),
  z.object({...base,type:z.literal('player-reaction'),targetPlayerId:playerId,kind:z.enum(['flower','egg']),quantity:z.union([z.literal(1),z.literal(10)]),setupId:z.string().uuid()}),
  z.object({...base,type:z.literal('send-paper-note'),targetPlayerId:playerId,setupId:z.string().uuid(),text:z.string()}),
  z.object({...base,type:z.literal('chat'),text:z.string().trim().min(1).max(500)}),
  z.object({...base,type:z.literal('debug'),action:z.enum(['start-solo','expire-effects','countdown-to-one'])}),
  z.object({...base,type:z.literal('debug'),action:z.literal('grant-card'),playerId,cardId:debugCardId,makeTurn:z.boolean().optional()}),
  z.object({...base,type:z.literal('debug'),action:z.enum(['set-turn','fail-by-guess','clear-hand']),playerId}),
  z.object({...base,type:z.literal('debug'),action:z.literal('set-attempts'),playerId,attempts:z.number().int().min(1).max(20)}),
  z.object({...base,type:z.literal('admin-skip'),code,turnId}),
  ...(['admin-kick','admin-transfer'] as const).map(type=>z.object({...base,type:z.literal(type),code,playerId})),
  z.object({...base,type:z.literal('admin-close'),code})
];
export function parseCommand(raw:unknown):Command {
  for(const schema of schemas){const value=schema.safeParse(raw);if(value.success)return value.data as Command;}
  throw new E.GameError('操作格式不正确');
}
type Client={ws:WebSocket;session:Session;tokens:number;at:number;drawTokens:number;drawAt:number};
export class Hub {
  rooms=new Map<string,RoomState>(); private clients=new Set<Client>(); private tail:Promise<unknown>=Promise.resolve();
  private drawings=new Map<string,{id:string;strokes:DrawingStroke[];pointCount:number}>();
  private away=new Map<string,number>(); private timer?:NodeJS.Timeout; private recent=new Map<string,number>();
  private cleanupTimer?:NodeJS.Timeout;
  private drawingActivity=new Map<string,number>();
  constructor(private store:Store,private cards:CardProvider,private hostGraceMs=30000,private debugEnabled=false,private opsReporter?:OpsReporter,private chatAdapter?:ReturnType<typeof createChatAdapter>){}
  async init(){
    for(const r of await this.store.loadRooms()){
      // Rooms saved before unlimited rounds may be at their old match boundary.
      if(r.phase==='match-end')r.phase='round-end';
      r.turnCycle??=Math.max(1,...r.entries.map(e=>e.turns));
      r.turnCycleStartPlayerId??=r.entries[(r.round-1)%r.entries.length]?.playerId;
      r.settings={...(r.settings.textMode?{textMode:true}:{}),mode:r.settings.mode,attempts:r.settings.attempts,itemCards:r.settings.itemCards,initialDrawing:r.settings.mode==='custom'&&r.settings.initialDrawing};
      this.rooms.set(r.code,r);
    }
    await this.cleanupRooms();
    this.chatAdapter?.start(()=>[...this.rooms.values()].filter(room=>room.phase!=='closed')
      .map(room=>this.chatState(room)),job=>this.deliverChat(job));
    this.timer=setInterval(()=>void this.enqueue(async()=>{await this.persistDrawingActivity();await this.transferOfflineHosts();await this.expireVisualEffects();}).catch(()=>console.error('Room timer failed')),1000);
    this.timer.unref();
    this.cleanupTimer=setInterval(()=>void this.cleanupRooms().catch(()=>console.error('Room cleanup failed')),ROOM_CLEANUP_INTERVAL_MS);
    this.cleanupTimer.unref();
  }
  async close(){clearInterval(this.timer);clearInterval(this.cleanupTimer);for(const c of this.clients)c.ws.close(1001,'服务正在重启');await this.enqueue(()=>this.persistDrawingActivity());await this.opsReporter?.close();await this.chatAdapter?.close();}
  async updateIdentity(session:Session, persist:()=>Promise<void>, revoke=false){
    return this.enqueue(async()=>{
      const room=this.roomFor(session.playerId);
      const prior=[...this.clients].find(c=>c.session.playerId===session.playerId)?.session.pink ?? room?.pinkMembers?.[session.playerId];
      E.requireGame(!room||revoke||prior?.userId===session.pink?.userId,'请先离开房间再关联或切换账号');
      E.requireGame(!room||room.players.find(p=>p.id===session.playerId)?.name===session.name,'请先离开房间再更改昵称');
      const next=room?structuredClone(room):undefined;
      if(next){
        next.pinkMembers??={};
        if(session.pink)next.pinkMembers[session.playerId]=session.pink;
        else delete next.pinkMembers[session.playerId];
      }
      await persist();
      if(next){await this.store.saveRoom(next);this.rooms.set(next.code,next);}
      for(const c of this.clients)if(c.session.playerId===session.playerId){delete c.session.pink;Object.assign(c.session,session);}
    });
  }
  online(){return new Set([...this.clients].filter(c=>c.ws.readyState===WebSocket.OPEN).map(c=>c.session.playerId));}
  private onlineFor(r:RoomState){const online=this.online();if(this.debugEnabled)for(const player of r.players)if(!player.left&&player.id==='debug-bot:'+r.code)online.add(player.id);return online;}
  roomFor(id:string){return [...this.rooms.values()].find(r=>r.phase!=='closed'&&r.players.some(p=>p.id===id&&!p.left));}
  private enqueue<T>(fn:()=>Promise<T>):Promise<T>{const task=this.tail.then(fn,fn);this.tail=task.catch(()=>{});return task;}
  send(ws:WebSocket,message:ServerMessage){if(ws.readyState===WebSocket.OPEN){if(ws.bufferedAmount>1024*1024){ws.close(1013,'连接过慢，请重连');return;}ws.send(JSON.stringify(message));}}
  attach(ws:WebSocket,session:Session){
    const c={ws,session,tokens:30,at:Date.now(),drawTokens:24,drawAt:Date.now()};this.clients.add(c);
    const hosted=this.roomFor(session.playerId);if(hosted?.hostId===session.playerId)this.away.delete(hosted.code);
    this.broadcast();
    ws.on('message',data=>{
      let command:Command;
      try{command=parseCommand(JSON.parse(data.toString()));}catch{this.send(ws,{type:'error',message:'操作格式不正确'});return;}
      const now=Date.now();
      if(command.type==='drawing-stroke'){
        c.drawTokens=Math.min(24,c.drawTokens+(now-c.drawAt)/1000*15);c.drawAt=now;
        if(c.drawTokens<1){this.send(ws,{type:'error',id:command.id,message:'绘画太快，请稍候'});return;}c.drawTokens--;
        const stroke=command;
        void this.enqueue(async()=>this.handleDrawingStroke(session,stroke)).then(()=>this.send(ws,{type:'ack',id:stroke.id})).catch(error=>{
          this.send(ws,{type:'error',id:stroke.id,message:error instanceof E.GameError?error.message:'绘画失败'});
        });
        return;
      }
      c.tokens=Math.min(30,c.tokens+(now-c.at)/1000*5);c.at=now;
      if(c.tokens<1){this.send(ws,{type:'error',id:command.id,message:'操作过于频繁，请稍候'});return;}c.tokens--;
      void this.handle(session,command).then(result=>{if(result)this.send(ws,result);this.send(ws,{type:'ack',id:command.id});}).catch(error=>{
        if(!(error instanceof E.GameError))console.error('Command failed:',error instanceof Error?error.message:'unknown');
        this.send(ws,{type:'error',id:command.id,message:error instanceof E.GameError?error.message:'保存失败，请重试'});
      });
    });
    ws.on('close',()=>{this.clients.delete(c);this.broadcast();});
    ws.on('error',()=>{});
  }
  private adminRooms():AdminRoom[]{const online=this.online();return [...this.rooms.values()].filter(r=>r.phase!=='closed').map(r=>({code:r.code,canSkipTurn:E.canSkipTurn(r),phase:r.phase,round:r.round,hostId:r.hostId,turnId:r.turnId,turnPlayerId:r.turnPlayerId,players:E.members(r).map(p=>({id:p.id,name:p.name,online:online.has(p.id)}))}));}
  private handleDrawingStroke(session:Session,c:Extract<Command,{type:'drawing-stroke'}>){
    E.requireGame(session.expiresAt>Date.now(),'会话已过期');
    const room=this.roomFor(session.playerId);
    if(room?.phase==='drawing'){
      E.addInitialDrawingStroke(room,session.playerId,c.drawingId,c.points,c.continuation);
      this.drawingActivity.set(room.code,Date.now());
      for(const client of this.clients)if(client.session.playerId===session.playerId)this.send(client.ws,{type:'drawing-stroke',drawingId:c.drawingId,points:c.points,continuation:c.continuation});
      return;
    }
    E.requireGame(room?.phase==='guessing'&&room.drawing?.id===c.drawingId&&room.drawing.drawerId===session.playerId,'当前不能绘画');
    let drawing=this.drawings.get(room.code);
    if(!drawing||drawing.id!==c.drawingId){drawing={id:c.drawingId,strokes:[],pointCount:0};this.drawings.set(room.code,drawing);}
    E.requireGame(drawing.pointCount+c.points.length<=12000,'画板已达到笔画上限，请关闭画板');
    E.requireGame(!c.continuation||drawing.strokes.length>0,'笔画已失效，请重新落笔');
    if(c.continuation)drawing.strokes.at(-1)!.points.push(...c.points);
    else {E.requireGame(drawing.strokes.length<500,'画板已达到笔画上限，请关闭画板');drawing.strokes.push({points:[...c.points]});}
    drawing.pointCount+=c.points.length;
    this.drawingActivity.set(room.code,Date.now());
    for(const client of this.clients)if(this.roomFor(client.session.playerId)?.code===room.code)this.send(client.ws,{type:'drawing-stroke',drawingId:c.drawingId,points:c.points,continuation:c.continuation});
  }
  private chatChannel(room:RoomState){
    return 'ygo:'+chatKey(room.code+':'+room.createdAt).slice(0,32);
  }
  private chatState(room:RoomState):ChatState {
    const members=E.members(room).filter(player=>this.onlineFor(room).has(player.id));
    const owner=room.players.find(player=>player.id===room.hostId)?.name;
    return {type:'channel.state',channel:this.chatChannel(room),name:owner?owner+'的猜卡房间':'猜卡房间',
      phase:room.phase==='closed'?'closed':room.phase==='lobby'?'waiting':room.phase==='match-end'?'finished':'playing',
      memberCount:members.length,maxLength:500,members:members.map(player=>{
        const pink=room.pinkMembers?.[player.id];
        return {key:pink?'core:'+pink.coreUserId:'guest:'+chatKey(player.id),name:player.name};
      })};
  }
  private deliverChat(job:Delivery){
    return this.enqueue(async()=>{
      const room=[...this.rooms.values()].find(candidate=>this.chatChannel(candidate)===job.channel);
      if(!room||room.phase==='closed'||!job.text.trim()||job.text.length>500)return '房间不可用';
      if(room.chat.some(message=>message.id===job.id))return undefined;
      const updated=structuredClone(room);
      updated.chat=[...updated.chat,{id:job.id,text:job.text,name:job.actor.name,source:'pinkki' as const,time:job.time}].slice(-100);
      updated.lastActivityAt=Date.now();
      updated.version++;
      await this.store.saveRoom(updated);
      this.rooms.set(updated.code,updated);
      this.broadcast();
      return undefined;
    });
  }
  broadcast(){
    for(const [code,drawing] of this.drawings)if(this.rooms.get(code)?.drawing?.id!==drawing.id)this.drawings.delete(code);
    for(const c of this.clients){
      if(c.session.expiresAt<=Date.now()){c.ws.close(1008,'会话已过期');continue;}
      const r=this.roomFor(c.session.playerId);
      const view=r?E.view(r,c.session.playerId,this.onlineFor(r),this.debugEnabled&&r.hostId===c.session.playerId):null;
      if(view?.drawing&&view.phase!=='drawing')view.drawingStrokes=this.drawings.get(r!.code)?.id===view.drawing.id?this.drawings.get(r!.code)!.strokes:[];
      if(view&&r)view.chatChannel=this.chatChannel(r);
      this.send(c.ws,{type:'snapshot',room:view});
      if(c.session.admin)this.send(c.ws,{type:'admin-rooms',rooms:this.adminRooms()});
    }
  }
  private requireMember(session:Session){const r=this.roomFor(session.playerId);E.requireGame(r,'你尚未进入房间');return r;}
  private precheck(session:Session,c:Command){
    if(c.type==='create'||c.type==='join')E.requireGame(Boolean(session.name.trim()),'请先输入游戏昵称');
    E.requireGame(session.expiresAt>Date.now(),'会话已过期，请刷新页面');
    if(c.type==='debug'){
      E.requireGame(this.debugEnabled,'调试控制台仅在本地开发模式可用');
      const r=this.requireMember(session);
      E.requireGame(r.hostId===session.playerId,'只有房主可以使用调试控制台');
    }
    if(c.type.startsWith('admin-'))E.requireGame(session.admin,'需要超级管理员权限');
    if(c.type==='guess'||c.type==='give-up'||c.type==='set-card'){
      const r=this.requireMember(session);
      E.requireGame(c.type==='give-up'||!r.settings.textMode,'自定义模式请提交文字');
      if(c.type==='guess'||c.type==='give-up')E.validateTurn(r,session.playerId,c.turnId);
      else E.requireGame(r.phase==='setting'&&r.setupId===c.setupId&&r.entries.some(e=>e.playerId===session.playerId&&!e.submitted),'当前不能出题');
    }
  }
  async handle(session:Session,c:Command):Promise<ServerMessage|void>{
    // Fetch before the commit queue so a slow card API cannot block room chat.
    const key=session.playerId+':'+c.id;
    const existing=this.roomFor(session.playerId);
    if(this.recent.has(key)||existing?.processed.some(p=>p.key===key))return;
    this.precheck(session,c);
    let card:Card|undefined,pool:Card[]|undefined,changeoverCard:Card|undefined;
    if(c.type==='guess'||c.type==='set-card')card=await this.cards.card(c.cardId);
    if(c.type==='use-item-card'){
      const r=this.requireMember(session);
      if(r.entries.find(entry=>entry.playerId===session.playerId)?.itemCards?.some(item=>item.instanceId===c.instanceId&&item.cardId==='changeover-card')){
        E.validateTurn(r,session.playerId,c.turnId);
        changeoverCard=await this.cards.card(DRAGONMAID_IDS[randomInt(DRAGONMAID_IDS.length)]);
        E.requireGame(DRAGONMAID_IDS.some(id=>id===changeoverCard!.id)&&changeoverCard.types.includes('怪兽'),'半龙女仆卡牌资料暂不可用，请稍后重试');
      }
    }
    if(c.type==='start'){
      const r=this.requireMember(session);
      E.requireGame(r.hostId===session.playerId,'只有房主可以执行此操作');
      if(r.settings.mode==='random')pool=await this.cards.pool();
    }
    return this.enqueue(async()=>{
      if(this.recent.has(key))return;
      this.precheck(session,c);
      if(c.type==='admin-list')return {type:'admin-rooms',rooms:this.adminRooms()};
      let r:RoomState;let audit:Audit|undefined;let previousRoom:RoomState|undefined;
      if(c.type==='create'){
        E.requireGame(!this.roomFor(session.playerId),'请先离开当前房间');
        let roomCode='';const chars='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        do{roomCode=Array.from({length:6},()=>chars[randomInt(chars.length)]).join('');}while(this.rooms.has(roomCode));
        r=E.createRoom(roomCode,session.playerId,session.name,c.settings);
        E.system(r,session.name+' 创建了房间');
      }else if(c.type==='join'){
        const found=this.rooms.get(c.code);E.requireGame(found&&found.phase!=='closed','找不到这个房间');
        const current=this.roomFor(session.playerId);
        if(current?.code===c.code)return;
        r=structuredClone(found);E.join(r,session.playerId,session.name);
        if(current){previousRoom=structuredClone(current);E.leave(previousRoom,session.playerId,this.online());previousRoom.version++;previousRoom.lastActivityAt=Date.now();}
      }else{
        const found='code' in c?this.rooms.get(c.code):this.roomFor(session.playerId);
        E.requireGame(found&&found.phase!=='closed','房间不存在或已关闭');r=structuredClone(found);
        if(r.processed.some(p=>p.key===key))return;
        const host=()=>E.requireGame(r.hostId===session.playerId,'只有房主可以执行此操作');
        switch(c.type){
          case 'ready':E.requireGame(r.phase==='lobby','当前不在准备阶段');r.players.find(p=>p.id===session.playerId)!.ready=c.ready;break;
          case 'update-settings':host();E.updateSettings(r,c.settings);break;
          case 'shuffle':host();E.shuffleSeats(r);break;
          case 'start':host();E.startRound(r,pool);break;
          case 'next':host();E.returnToLobby(r);break;
          case 'set-concept':E.submitConcept(r,session.playerId,c.text,c.setupId);break;
          case 'guess-concept':E.guessConcept(r,session.playerId,c.text,c.turnId,this.online());break;
          case 'vote':E.castVote(r,session.playerId,c.choice,c.turnId);break;
          case 'end-vote':E.endVote(r,session.playerId,c.turnId);break;
          case 'set-card':E.submitCard(r,session.playerId,card!,c.setupId);break;
          case 'guess':E.guess(r,session.playerId,card!,c.turnId);break;
          case 'use-item-card':E.useItemCard(r,session.playerId,c.instanceId,c.turnId,c.targetPlayerId,this.onlineFor(r),changeoverCard);break;
          case 'drawing-close':if(r.phase==='drawing'){E.completeInitialDrawing(r,session.playerId,c.drawingId);break;}E.requireGame(r.drawing?.id===c.drawingId&&r.drawing.drawerId===session.playerId,'只有绘画者可以关闭画板');r.drawing=undefined;E.system(r,'绘画结束，画板已关闭','item-card');break;
          case 'drawing-stroke':throw new E.GameError('绘画消息无法保存');
          case 'give-up':E.giveUp(r,session.playerId,c.turnId);break;
          case 'skip':E.skip(r,session.playerId,c.turnId,r.turnPlayerId!==session.playerId&&(r.hostId===session.playerId||session.admin));break;
          case 'kick':host();E.requireGame(c.playerId!==session.playerId,'房主不能移除自己');E.leave(r,c.playerId,this.online(),'房主');break;
          case 'leave':E.leave(r,session.playerId,this.online());break;
          case 'player-reaction':E.sendPlayerReaction(r,session.playerId,c.targetPlayerId,c.kind,c.quantity,c.setupId);break;
          case 'send-paper-note':E.sendPaperNote(r,session.playerId,c.targetPlayerId,c.setupId,c.text);break;
          case 'chat':r.chat.push({id:c.id,playerId:session.playerId,name:r.players.find(p=>p.id===session.playerId)?.name??session.name,text:c.text,time:Date.now()});r.chat=r.chat.slice(-100);break;
          case 'debug':host();E.debugAction(r,c);break;
          case 'admin-skip':E.skip(r,session.playerId,c.turnId,true);break;
          case 'admin-kick':E.leave(r,c.playerId,this.online(),'管理员');break;
          case 'admin-transfer':E.requireGame(E.members(r).some(p=>p.id===c.playerId)&&this.online().has(c.playerId),'请选择在线的房间成员');r.hostId=c.playerId;E.system(r,'管理员已转移房主');break;
          case 'admin-close':delete r.vote;r.phase='closed';r.turnId='';r.turnPlayerId=null;break;
        }
        if(c.type.startsWith('admin-'))audit={actor:session.playerId,action:c.type,target:r.code+('playerId'in c?':'+c.playerId:'')};
      }
      if(c.type==='create'||c.type==='join'){r.pinkMembers??={};if(session.pink)r.pinkMembers[session.playerId]=session.pink;else delete r.pinkMembers[session.playerId];}
      const oldRound=this.rooms.get(r.code)?.round??0;
      if(r.round>oldRound){r.pinkParticipants=Object.fromEntries(r.entries.map(e=>[e.playerId,(r.pinkMembers?.[e.playerId]?.verifiedAt??0)>Date.now()-5*60000?r.pinkMembers![e.playerId].coreUserId:null]));}
      r.lastActivityAt=Date.now();
      r.version++;r.processed.push({key,at:r.lastActivityAt});r.processed=r.processed.slice(-500);
      if(previousRoom)await this.store.saveRooms([previousRoom,r]);
      else await this.store.saveRoom(r,audit);
      if(previousRoom){
        this.reportGameEvents(this.rooms.get(previousRoom.code),previousRoom,'switch-room');
        this.rooms.set(previousRoom.code,previousRoom);
      }
      this.reportGameEvents(this.rooms.get(r.code),r,c.type);
      this.rooms.set(r.code,r);this.recent.set(key,Date.now());
      if(this.chatAdapter){
        if(previousRoom)this.chatAdapter.events(this.chatState(previousRoom));
        const state=this.chatState(r);
        if(c.type==='chat'){
          const pink=r.pinkMembers?.[session.playerId];
          const message=r.chat.at(-1)!;
          this.chatAdapter.events(state,{type:'message.created',channel:state.channel,
            id:chatKey(session.playerId+':'+c.id),actor:{key:pink?'core:'+pink.coreUserId:'guest:'+chatKey(session.playerId),
              name:message.name},text:message.text});
        }else this.chatAdapter.events(state);
      }
      if(this.recent.size>3000){for(const [k,at]of this.recent)if(at<Date.now()-3600000||this.recent.size>3000)this.recent.delete(k);}
      this.broadcast();
      // Transient event: emit only after saving, never replay on reconnect or command retry.
      if(c.type==='player-reaction'){
        const reaction={id:session.playerId+':'+c.id,senderPlayerId:session.playerId,targetPlayerId:c.targetPlayerId,kind:c.kind,quantity:c.quantity,setupId:r.setupId};
        for(const client of this.clients)if(client.session.expiresAt>Date.now()&&this.roomFor(client.session.playerId)?.code===r.code)this.send(client.ws,{type:'player-reaction',reaction});
      }
    });
  }
  private reportGameEvents(before:RoomState|undefined,after:RoomState,reason:string){
    if(!this.opsReporter)return;
    for(const event of gameEvents(before,after,reason))this.opsReporter.report(event);
  }
  async cleanupRooms(){
    return this.enqueue(async()=>{
      const cutoff=Date.now()-ROOM_IDLE_MS;
      const expired=[...this.rooms.values()].filter(r=>r.phase==='closed'||Math.max(lastActivity(r),this.drawingActivity.get(r.code)??0)<=cutoff);
      if(!expired.length)return;
      // Delete durable state first; a failed transaction must leave live rooms intact.
      await this.store.deleteRooms(expired.map(r=>r.code));
      for(const r of expired){
        this.reportGameEvents(r,{...r,phase:'closed'},'idle-timeout');
        this.chatAdapter?.events({...this.chatState(r),phase:'closed',memberCount:0,members:[]});
        this.rooms.delete(r.code);
        this.away.delete(r.code);
        this.drawings.delete(r.code);
        this.drawingActivity.delete(r.code);
      }
      this.broadcast();
    });
  }
  private async persistDrawingActivity(){
    for(const [code,at] of this.drawingActivity){
      const old=this.rooms.get(code);
      if(old&&(at>lastActivity(old)||old.initialDrawings)){
        const r=structuredClone(old);r.lastActivityAt=Math.max(at,lastActivity(old));
        await this.store.saveRoom(r);
        this.rooms.set(code,r);
      }
      this.drawingActivity.delete(code);
    }
  }
  async transferOfflineHosts(){
    const online=this.online();
    for(const old of this.rooms.values()){
      if(old.phase==='closed'||online.has(old.hostId)){this.away.delete(old.code);continue;}
      const since=this.away.get(old.code)??Date.now();this.away.set(old.code,since);
      if(Date.now()-since<this.hostGraceMs)continue;
      const successor=E.members(old).find(p=>online.has(p.id));
      if(!successor)continue;
      const r=structuredClone(old);r.hostId=successor.id;r.version++;E.system(r,'房主暂时离线，已由 '+successor.name+' 接任');
      await this.store.saveRoom(r);this.rooms.set(r.code,r);this.away.delete(r.code);this.broadcast();
    }
  }
  private async expireVisualEffects(){
    for(const old of this.rooms.values()){
      if(!old.visualEffects?.moonArrows&&!old.visualEffects?.roaches&&!old.visualEffects?.masks&&!old.visualEffects?.dragonmaidOutfits&&!old.visualEffects?.lightning&&!old.visualEffects?.distortion&&!old.visualEffects?.fireballs&&!old.visualEffects?.faceDown&&!old.visualEffects?.clownNames)continue;
      const r=structuredClone(old);
      if(!E.expireVisualEffects(r))continue;
      r.version++;
      await this.store.saveRoom(r);
      this.rooms.set(r.code,r);
      this.broadcast();
    }
  }
}
