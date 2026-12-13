// Mail flow → AI drafts: an AI model writes a reply draft for every new message in the chosen
// mailboxes. Drafts are never sent automatically.
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Plus, Sparkles, Trash, Wand2, X } from 'lucide-react';
import { del, get, post, put } from '../../lib/api';
import { timeAgo } from '../../lib/format';
import { useAction } from '../../lib/hooks';
import type { MailboxAdmin } from '../../lib/types';
import { Button } from '../../components/ui/button';
import { ChoiceCards, Field, Input, PasswordInput, Switch, Textarea } from '../../components/ui/form';
import { Card, CardHeader, EmptyState, PageSpinner, StatusPill } from '../../components/ui/misc';
import { Dialog } from '../../components/ui/overlay';
import { AddressPicker } from './WebhooksTab';

type Provider = 'anthropic' | 'openai' | 'mistral';

interface Rule {
  id?: number;
  name: string;
  addresses: string[];
  senders: string[];
  provider: Provider;
  model: string;
  baseUrl: string | null;
  apiKey: string;
  keyHint?: string;
  prompt: string;
  enabled: boolean;
  lastStatus?: 'ok' | 'error' | null;
  lastError?: string | null;
  lastAt?: number | null;
  last30Days?: Partial<Record<'done' | 'skipped' | 'failed' | 'pending' | 'running', number>>;
}

const MODELS: Record<Provider, string[]> = {
  anthropic: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
  openai: [],
  mistral: ['mistral-large-latest', 'mistral-medium-latest', 'mistral-small-latest'],
};

const DEFAULT_URL: Record<Provider, string> = {
  anthropic: 'https://api.anthropic.com',
  openai: 'https://api.openai.com/v1',
  mistral: 'https://api.mistral.ai/v1',
};

const KEY_PLACEHOLDER: Record<Provider, string> = { anthropic: 'sk-ant-…', openai: 'sk-…', mistral: 'Mistral API key' };

const PROMPT_PLACEHOLDER = `Example:
You answer customer support email for our product.
Write in English, friendly and short.
Refunds: once a track was processed we do not refund; offer to switch the yearly plan to monthly.
Sign as "The team".`;

const BLANK: Rule = { name: '', addresses: [], senders: [], provider: 'anthropic', model: 'claude-opus-5-5', baseUrl: null, apiKey: '', prompt: '', enabled: true };

export function AiDraftsTab() {
  const q = useQuery({ queryKey: ['admin', 'ai-drafts'], queryFn: () => get<Rule[]>('/admin/ai-drafts') });
  const [editing, setEditing] = useState<Rule | null>(null);
  const { run } = useAction();
  if (q.isLoading) return <PageSpinner />;
  const rules = q.data ?? [];
  const scope = (r: Rule) => (r.addresses.length ? r.addresses.join(', ') : 'All mail') + (r.senders.length ? ` · from ${r.senders.join(', ')}` : '');
  const stats = (r: Rule) => {
    const s = r.last30Days ?? {};
    const parts = [s.done ? `${s.done} drafted` : '', s.failed ? `${s.failed} failed` : ''].filter(Boolean);
    return parts.length ? ` · ${parts.join(', ')} in 30 days` : '';
  };
  return (
    <Card>
      <CardHeader
        icon={<Sparkles className="h-5 w-5" />}
        title="AI drafts"
        description="An AI writes a reply draft for each new message. You review it, edit it and send it yourself: nothing is sent automatically."
        action={
          <Button size="sm" icon={<Plus className="h-4 w-4" />} onClick={() => setEditing({ ...BLANK })}>
            New rule
          </Button>
        }
      />
      {rules.length === 0 ? (
        <EmptyState icon={<Sparkles />} title="No AI drafts yet" action={<Button size="sm" variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => setEditing({ ...BLANK })}>New rule</Button>}>
          Pick the mailboxes, an AI provider with your API key, and the instructions it should follow.
        </EmptyState>
      ) : (
        <div className="divide-y divide-border">
          {rules.map((r) => (
            <div key={r.id} className="flex items-center gap-3 px-5 py-3">
              <Switch checked={r.enabled} label={`Enable ${r.name || 'rule'}`} onChange={(v) => run('t', () => put(`/admin/ai-drafts/${r.id}`, { ...payloadOf(r), enabled: v }).then(() => q.refetch()))} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-sm font-medium">
                  {r.name || 'AI drafts'}
                  {r.lastStatus === 'ok' && <StatusPill tone="success">OK</StatusPill>}
                  {r.lastStatus === 'error' && <StatusPill tone="danger">Failing</StatusPill>}
                </div>
                <div className="truncate text-xs text-muted">
                  {r.model} · {scope(r)}
                  {stats(r)}
                  {r.lastAt ? ` · last run ${timeAgo(r.lastAt)}` : ''}
                </div>
                {r.lastStatus === 'error' && r.lastError && <div className="truncate text-xs text-danger">{r.lastError}</div>}
              </div>
              <Button size="xs" variant="ghost" onClick={() => setEditing({ ...r, apiKey: '' })}>
                Edit
              </Button>
              <Button size="xs" variant="ghost" aria-label="Delete" icon={<Trash className="h-3.5 w-3.5" />} onClick={() => run('d', () => del(`/admin/ai-drafts/${r.id}`).then(() => q.refetch()), 'Rule deleted')} />
            </div>
          ))}
        </div>
      )}
      {editing && (
        <RuleDialog
          rule={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            q.refetch();
          }}
        />
      )}
    </Card>
  );
}

function payloadOf(r: Rule) {
  return { name: r.name, addresses: r.addresses, senders: r.senders, provider: r.provider, model: r.model, baseUrl: r.baseUrl || null, apiKey: r.apiKey, prompt: r.prompt, enabled: r.enabled };
}

function RuleDialog({ rule, onClose, onSaved }: { rule: Rule; onClose: () => void; onSaved: () => void }) {
  const [r, setR] = useState<Rule>(rule);
  const [sample, setSample] = useState({ from: 'customer@example.com', subject: 'Question about my order', body: 'Hello, I paid yesterday but I cannot find my download. Can you help?' });
  const [testReply, setTestReply] = useState<{ reply: string; to: string | null } | null>(null);
  const { run, busy } = useAction();
  const boxes = useQuery({ queryKey: ['admin', 'mailboxes'], queryFn: () => get<MailboxAdmin[]>('/admin/mailboxes') });
  const known = [...new Set((boxes.data ?? []).flatMap((b) => [b.address, ...b.aliases.map((a) => a.address)]))].sort();
  const domains = [...new Set(known.map((a) => `@${a.split('@')[1]}`))].sort();
  const hasKey = !!r.apiKey || !!rule.keyHint;
  const ready = !!r.model.trim() && hasKey;
  const addTo = (key: 'addresses' | 'senders') => (raw: string) => {
    const v = raw.trim().toLowerCase();
    if (v) setR((cur) => ({ ...cur, [key]: [...new Set([...cur[key], v])] }));
  };
  const chips = (key: 'addresses' | 'senders', empty: string) => (
    <div className="flex flex-wrap gap-1.5">
      {r[key].length === 0 && <span className="text-[12.5px] text-muted">{empty}</span>}
      {r[key].map((a) => (
        <span key={a} className="inline-flex h-6 items-center gap-1 rounded-full bg-primary-soft pr-1 pl-2.5 text-[12px] text-primary-text">
          {a}
          <button type="button" aria-label={`Remove ${a}`} className="grid h-4 w-4 place-items-center rounded-full hover:bg-primary/15" onClick={() => setR((cur) => ({ ...cur, [key]: cur[key].filter((x) => x !== a) }))}>
            <X className="h-3 w-3" />
          </button>
        </span>
      ))}
    </div>
  );
  const save = () => run('save', () => (r.id ? put(`/admin/ai-drafts/${r.id}`, payloadOf(r)) : post('/admin/ai-drafts', payloadOf(r))).then(onSaved), 'Rule saved');
  const test = () =>
    run('test', async () => {
      setTestReply(null);
      const res = await post<{ ok: boolean; reply: string | null; to: string | null; error: string | null }>(`/admin/ai-drafts/test${r.id ? `?id=${r.id}` : ''}`, { ...payloadOf(r), sample });
      if (!res.ok) throw new Error(res.error ?? 'The test failed.');
      setTestReply({ reply: res.reply ?? '', to: res.to });
    });

  return (
    <Dialog
      open
      onClose={onClose}
      title={r.id ? 'Edit AI drafts rule' : 'New AI drafts rule'}
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy === 'save'} disabled={!ready} onClick={save}>
            Save rule
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        <ChoiceCards
          value={r.provider}
          onChange={(provider) => setR({ ...r, provider, model: MODELS[provider][0] ?? '', baseUrl: null })}
          options={[
            { value: 'anthropic', label: 'Claude', hint: 'API key from console.anthropic.com.' },
            { value: 'mistral', label: 'Mistral', hint: 'API key from console.mistral.ai.' },
            { value: 'openai', label: 'OpenAI or compatible', hint: 'OpenAI, OpenRouter or any chat completions API.' },
          ]}
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name">
            <Input value={r.name} onChange={(e) => setR({ ...r, name: e.target.value })} placeholder="Support replies" />
          </Field>
          <Field label="Model">
            <Input value={r.model} onChange={(e) => setR({ ...r, model: e.target.value.trim() })} placeholder={MODELS[r.provider][0] ?? 'Model name'} list={`models-${r.provider}`} />
            <datalist id={`models-${r.provider}`}>
              {MODELS[r.provider].map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </Field>
          <Field label="API key" hint={rule.keyHint ? `Saved key ${rule.keyHint}. Leave empty to keep it.` : 'Stored encrypted. It is never shown again.'}>
            <PasswordInput value={r.apiKey} onChange={(e) => setR({ ...r, apiKey: e.target.value.trim() })} placeholder={rule.keyHint ? 'Keep the saved key' : KEY_PLACEHOLDER[r.provider]} autoComplete="off" />
          </Field>
          <Field label="API URL" hint={`Optional. Leave empty for ${DEFAULT_URL[r.provider].replace('https://', '')}.`}>
            <Input value={r.baseUrl ?? ''} onChange={(e) => setR({ ...r, baseUrl: e.target.value.trim() || null })} placeholder={DEFAULT_URL[r.provider]} />
          </Field>
        </div>

        <div className="space-y-3 rounded-lg border border-border p-4">
          <div className="text-[13px] font-medium">Draft replies for mail sent to</div>
          {chips('addresses', 'Every address (leave empty for all mail)')}
          <AddressPicker known={known} domains={domains} chosen={r.addresses} onAdd={addTo('addresses')} />
        </div>

        <div className="space-y-3 rounded-lg border border-border p-4">
          <div className="text-[13px] font-medium">Only for mail from</div>
          {chips('senders', 'Any person (leave empty for every sender)')}
          <AddressPicker known={[]} domains={[]} chosen={r.senders} onAdd={addTo('senders')} />
          <div className="text-xs text-muted">
            Newsletters, automated mail and no-reply senders get a draft only if you list them here. When the sender is a no-reply address (a contact form, for example), the AI looks for the person&apos;s address in the message and puts it in the draft.
          </div>
        </div>

        <Field label="Instructions" hint="What the AI should know and how it should answer: tone, language, your policies, how to sign.">
          <Textarea value={r.prompt} onChange={(e) => setR({ ...r, prompt: e.target.value })} placeholder={PROMPT_PLACEHOLDER} rows={8} maxLength={20_000} />
        </Field>

        <div className="space-y-3 rounded-lg border border-border p-4">
          <div className="text-[13px] font-medium">Try it</div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="From">
              <Input value={sample.from} onChange={(e) => setSample({ ...sample, from: e.target.value })} />
            </Field>
            <Field label="Subject">
              <Input value={sample.subject} onChange={(e) => setSample({ ...sample, subject: e.target.value })} />
            </Field>
          </div>
          <Field label="Message">
            <Textarea value={sample.body} onChange={(e) => setSample({ ...sample, body: e.target.value })} rows={4} />
          </Field>
          <Button variant="ghost" icon={<Wand2 className="h-4 w-4" />} loading={busy === 'test'} disabled={!ready} onClick={test}>
            Write a test reply
          </Button>
          {testReply && (
            <div className="rounded-md bg-surface-2 p-3 text-[13px] whitespace-pre-wrap">
              {testReply.to && <div className="mb-2 text-xs text-muted">To: {testReply.to}</div>}
              {testReply.reply}
            </div>
          )}
        </div>
      </div>
    </Dialog>
  );
}
