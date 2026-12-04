import {useRef, useState, type FormEvent} from 'react';
import {toast} from 'sonner';
import {Button} from '@/components/ui/button';
import {Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle} from '@/components/ui/dialog';
import {Textarea} from '@/components/ui/textarea';
import {PAPER_NOTE_LIMIT, paperNoteLength} from '../shared/paper-note';
import type {Send} from './game';

interface Props {
  target: {id: string; name: string};
  setupId: string;
  send: Send;
  connected: boolean;
  onClose: () => void;
  restoreFocus: () => void;
}

function limitDraft(value: string) {
  if (paperNoteLength(value) <= PAPER_NOTE_LIMIT) return value;
  return Array.from(value.trimStart()).slice(0, PAPER_NOTE_LIMIT).join('');
}

export function PaperNoteDialog({target, setupId, send, connected, onClose, restoreFocus}: Props) {
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const composing = useRef(false);
  const length = paperNoteLength(draft);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!connected || pending.current || composing.current || !length || length > PAPER_NOTE_LIMIT) return;
    pending.current = true;
    setBusy(true);
    try {
      await send({type: 'send-paper-note', targetPlayerId: target.id, setupId, text: draft.trim()});
      onClose();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : '投递失败，请重试');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !pending.current) onClose(); }}>
    <DialogContent showCloseButton={!busy} onCloseAutoFocus={event => { event.preventDefault(); restoreFocus(); }}>
      <DialogTitle>小纸条提示</DialogTitle>
      <DialogDescription>给 {target.name} 的提示将匿名发送，全房间可见。</DialogDescription>
      <form className="grid gap-4" onSubmit={submit}>
        <div>
          <Textarea aria-label="提示内容" placeholder="写下提示…" value={draft} disabled={busy}
            onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={event => { composing.current = false; setDraft(limitDraft(event.currentTarget.value)); }}
            onChange={event => setDraft(composing.current ? event.target.value : limitDraft(event.target.value))}/>
          <div className="text-right text-sm text-muted-foreground">{length}/{PAPER_NOTE_LIMIT}</div>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>放弃</Button>
          <Button type="submit" disabled={!connected || busy || !length || length > PAPER_NOTE_LIMIT}>确认投递</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
