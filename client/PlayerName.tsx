import {createContext,useContext,useEffect,useRef,useState,type ReactNode} from 'react';
import {toast} from 'sonner';
import {DropdownMenu,DropdownMenuTrigger,DropdownMenuContent,DropdownMenuLabel,DropdownMenuSeparator,DropdownMenuItem} from '@/components/ui/dropdown-menu';
import type {RoomView} from '../shared/types';
import type {Send} from './game';

import {PlayerReactionEffects} from './PlayerReactionEffects';
import {PaperNoteDialog} from './PaperNoteDialog';

const ReactionContext=createContext<{room:RoomView;send:Send;connected:boolean}|null>(null);
export function PlayerReactions({room,send,connected,children}:{room:RoomView;send:Send;connected:boolean;children:ReactNode}) {
  return <ReactionContext.Provider value={{room,send,connected}}>{children}<PlayerReactionEffects room={room}/></ReactionContext.Provider>;
}


export function PlayerName({playerId,children}:{playerId:string;children:ReactNode}) {
  const context=useContext(ReactionContext);
  const [busy,setBusy]=useState(false);
  const pending=useRef(false);
  const [draftSetupId, setDraftSetupId] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const openingNote = useRef(false);
  const target=context?.room.players.find(p=>p.id===playerId);
  const self=context?.room.players.find(p=>p.id===context.room.selfId);
  const canWrite = context?.room.phase === 'guessing' && !context.room.myPaperNoteSent
    && !!self && !self.waiting && !self.left && !!target && !target.left && !target.waiting && self.id !== target.id;
  useEffect(() => {
    if (!canWrite) setDraftSetupId(null);
  }, [canWrite]);
  if(!context)return <>{children}</>;
  const {room,send,connected}=context;
  if(playerId===room.selfId||!target||target.left)return <>{children}</>;
  const allowance=self?.reactionAllowance??0;
  const enabled=connected&&!busy&&room.phase!=='lobby'&&room.phase!=='closed'&&!self?.waiting;
  const react=async(kind:'flower'|'egg',quantity:1|10)=>{
    if(pending.current)return;
    pending.current=true;setBusy(true);
    try{await send({type:'player-reaction',kind,quantity,targetPlayerId:playerId,setupId:room.setupId});}
    catch(error){toast.error(error instanceof Error?error.message:'互动失败，请重试');}
    finally{pending.current=false;setBusy(false);}
  };
  return <><DropdownMenu><DropdownMenuTrigger ref={trigger} className="player-reaction-trigger" aria-label={'与 '+target.name+' 互动'}>{children}</DropdownMenuTrigger>
    <DropdownMenuContent align="start" className="player-reaction-menu" onCloseAutoFocus={event => {
      if (openingNote.current) { event.preventDefault(); openingNote.current = false; }
    }}>
      <DropdownMenuLabel>互动额度：{allowance} / 100</DropdownMenuLabel>
      <p className="reaction-help">每个消耗 1 点，每局开始恢复 100 点</p>
      <DropdownMenuSeparator/>
      {(['flower','egg'] as const).map(kind=><div key={kind}>
        <DropdownMenuLabel>{kind==='flower'?'🌷 送花':'🥚 砸蛋'}</DropdownMenuLabel>
        {([1,10] as const).map(quantity=><DropdownMenuItem key={quantity} aria-label={(kind==='flower'?'送花':'砸蛋')+' x'+quantity} disabled={!enabled||allowance<quantity} onSelect={()=>void react(kind,quantity)}>
          {kind==='flower'?'送花':'砸蛋'} x{quantity}<span className="reaction-cost">{quantity} 点</span>
        </DropdownMenuItem>)}
      </div>)}
      <DropdownMenuSeparator/>
      <DropdownMenuItem disabled={!enabled || !canWrite} onSelect={() => {
        openingNote.current = true;
        setDraftSetupId(room.setupId);
      }}>
        小纸条提示<span className="reaction-cost">{room.myPaperNoteSent ? '本局已投递' : '每局游戏仅限一次'}</span>
      </DropdownMenuItem>
      {room.phase==='lobby'&&<p className="reaction-help">开局后可使用</p>}
      {self?.waiting&&<p className="reaction-help">下一局开局领取额度</p>}
    </DropdownMenuContent>
  </DropdownMenu>
    {canWrite && draftSetupId === room.setupId && <PaperNoteDialog target={target} setupId={draftSetupId}
      send={send} connected={connected} onClose={() => setDraftSetupId(null)} restoreFocus={() => trigger.current?.focus()}/>}
  </>;
}
