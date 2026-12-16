import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { StickyNote, Vote, ChevronDown } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { CONCEPT_LIMIT, conceptLength, validConcept } from '../shared/concept';
import type { RoomView, VoteChoice } from '../shared/types';
import type { Send } from './game';

export function ConceptToggle({ checked, onChange }: { checked: boolean; onChange: (enabled: boolean) => void }) {
  return <label className="item-cards-setting">
    <span>自定义模式</span>
    <input type="checkbox" aria-label="自定义模式" checked={checked} onChange={e => onChange(e.target.checked)} />
    <small>写下游戏王概念，由好友投票判定。开启后禁用道具卡。</small>
  </label>;
}

export function ConceptInput({ room, send, connected }: { room: RoomView; send: Send; connected: boolean }) {
  const composing = useRef(false);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const setting = room.phase === 'setting';
  const length = conceptLength(value);
  const valid = validConcept(value);
  const label = setting ? `为 ${room.nextPlayerName} 写一个游戏王概念` : '你猜自己的题目是什么？';
  return <form className="concept-input" onSubmit={async e => {
    e.preventDefault();
    if (composing.current || !valid || busy || !connected) return;
    setBusy(true);
    const text = value.trim();
    try {
      await send(setting ? { type: 'set-concept', text, setupId: room.setupId } : { type: 'guess-concept', text, turnId: room.turnId });
    } catch { /* The shared action handler displays server errors. */ }
    finally { setBusy(false); }
  }}>
    <label className="field-label" htmlFor="concept">{label}
      <span className={!valid && length ? 'over-limit' : ''}>{length} / {CONCEPT_LIMIT}</span>
    </label>
    <div>
      <input id="concept" className="text-input" autoComplete="off" aria-label={label}
        onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
        aria-invalid={!!value && !valid} value={value} onChange={e => setValue(e.target.value)}
        placeholder={setting ? '例如：手牌诱发' : '输入 1～20 个字符'} />
      <Button className="primary" disabled={!valid || !connected || busy}>{setting ? '确认出题' : '提交猜测'}</Button>
    </div>
  </form>;
}

export function ConceptNote({ concept, placeholder }: { concept?: string; placeholder: string }) {
  return <div className="card-frame concept-paper">
    <div className="concept-sheet">
      {concept ? <strong className={conceptLength(concept) > 8 ? 'long-concept' : ''}>{concept}</strong>
        : <span><StickyNote size={26} />{placeholder}</span>}
    </div>
  </div>;
}

// Mobile chat starts collapsed. Surface each new result once, including zero-voter guesses.
export function useConceptResult(room: RoomView) {
  const result = room.chat.findLast(m => m.kind === 'guess-correct' || m.kind === 'guess-wrong');
  const previous = useRef({ code: room.code, id: result?.id });
  useEffect(() => {
    if (room.settings.textMode && result && previous.current.code === room.code && previous.current.id !== result.id) {
      toast(result.text, { position: 'bottom-center', id: result.id, style: { pointerEvents: 'none' } });
    }
    previous.current = { code: room.code, id: result?.id };
  }, [room.code, room.settings.textMode, result]);
}

const choices: [VoteChoice, string][] = [['correct', '✅ 正确'], ['close', '🤏 接近'], ['wrong', '❌ 错误']];

export function ConceptVote({ room, send, connected }: { room: RoomView; send: Send; connected: boolean }) {
  const [busy, setBusy] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const vote = room.vote!;
  const guesser = room.players.find(p => p.id === room.turnPlayerId)!;
  const pending = vote.pendingIds.includes(room.selfId);
  const canEnd = room.hostId === room.selfId && guesser.id !== room.selfId;
  const waiting = room.players.filter(p => vote.pendingIds.includes(p.id));
  const submit = async (choice?: VoteChoice) => {
    if (busy || !connected) return;
    setBusy(true);
    const turnId = room.turnId;
    try {
      await send(choice ? { type: 'vote', choice, turnId } : { type: 'end-vote', turnId });
    } catch { /* Keep the controls available for retry. */ }
    finally { setBusy(false); }
  };
  const floating = pending && !collapsed;
  return <>
    {floating && <button className="vote-dock" type="button" onClick={() => setCollapsed(true)}>在此处投票</button>}
    <section className={'concept-vote' + (floating ? ' vote-toast' : '')} aria-label="猜测投票" aria-live="polite">
      <header><Vote size={18} /> 匿名投票 <span>{vote.voterIds.length - waiting.length} / {vote.voterIds.length} 人已投</span>
        {floating && <button type="button" aria-label="收起到回合操作区" onClick={() => setCollapsed(true)}><ChevronDown size={18}/></button>}
      </header>
      <p><b>{guesser.id === room.selfId ? '你' : guesser.name}</b> 猜测了「<strong>{vote.guess}</strong>」</p>
      {pending && <>
        <p>真实答案为「<strong>{guesser.concept}</strong>」，是否匹配？</p>
        <div className="vote-options">{choices.map(([choice, label]) =>
          <button type="button" key={choice} disabled={!connected || busy} onClick={() => void submit(choice)}>{label}</button>
        )}</div>
      </>}
      <footer>
        <small>等待 {waiting.map(p => p.name + (p.online ? '' : '（离线）')).join('、')}</small>
        {canEnd && <Button variant="outline" disabled={busy || !connected} onClick={() => void submit()}>结束投票</Button>}
      </footer>
      {canEnd && <small>提前结束时，未投票均按「错误」计算。</small>}
    </section>
  </>;
}
