import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useFakeApis } from '../helpers/fake';
import { Client, deliver, email, setupInstance } from '../helpers/client';
import { processAiDrafts } from '../../src/worker/services/ai-drafts';

interface Call {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

describe('AI drafts', () => {
  let admin: Client;
  let calls: Call[];
  let failWith: number | null;
  let claudeText: string;

  beforeEach(async () => {
    useFakeApis();
    const fallback = vi.mocked(globalThis.fetch).getMockImplementation()!;
    calls = [];
    failWith = null;
    claudeText = 'Hello Ann,\n\nYour download link is in your account.\n\nBest';
    vi.mocked(globalThis.fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      if (req.url.startsWith('https://claude.test/') || req.url.startsWith('https://oai.test/') || req.url.startsWith('https://api.mistral.ai/')) {
        calls.push({ url: req.url, headers: new Headers(req.headers), body: await req.json() });
        if (failWith) return Response.json({ type: 'error', error: { type: 'api_error', message: 'boom' } }, { status: failWith });
        if (!req.url.startsWith('https://claude.test/')) {
          const who = req.url.includes('mistral') ? 'Mistral' : 'OpenAI';
          return Response.json({ choices: [{ message: { role: 'assistant', content: `Hi from ${who}.` }, finish_reason: 'stop' }] });
        }
        return Response.json({
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-5-5',
          content: [{ type: 'text', text: claudeText }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 10 },
        });
      }
      return fallback(input, init);
    });
    admin = new Client();
    await setupInstance(admin);
  });

  const claudeRule = (extra: Record<string, unknown> = {}) => ({
    name: 'Support',
    provider: 'anthropic',
    model: 'claude-opus-5-5',
    baseUrl: 'https://claude.test',
    apiKey: 'sk-ant-test-secret-1234',
    prompt: 'Be brief. Refunds: offer the monthly plan.',
    ...extra,
  });

  async function threadOf(subject: string) {
    const { threads } = await admin.get('/api/threads?mailbox=all&view=inbox');
    const t = threads.find((x: { subject: string }) => x.subject === subject);
    return admin.get(`/api/threads/${t.id}`);
  }

  it('drafts a reply in the thread and never returns the key', async () => {
    await admin.post('/api/admin/ai-drafts', claudeRule({ addresses: ['admin@example.com'] }));
    await deliver(email({ subject: 'Where is my file?', body: 'I paid but got nothing.' }), { from: 'ann@sender.test', to: 'admin@example.com' });

    expect(calls).toHaveLength(1);
    const req = calls[0];
    expect(req.url).toBe('https://claude.test/v1/messages');
    expect(req.headers.get('anthropic-beta')).toContain('server-side-fallback-2026-07-01');
    expect(req.headers.get('authorization')).toBe('Bearer sk-ant-test-secret-1234');
    expect(req.body.model).toBe('claude-opus-5-5');
    expect(req.body.fallbacks).toBe('default');
    expect(req.body.system).toContain('Refunds: offer the monthly plan.');
    const user = (req.body.messages as { content: string }[])[0].content;
    expect(user).toContain('I paid but got nothing.');
    expect(user).toContain('answer-this="true"');

    const detail = await threadOf('Where is my file?');
    const draft = detail.messages.find((m: { status: string }) => m.status === 'draft');
    expect(draft).toBeTruthy();
    expect(draft.subject).toBe('Re: Where is my file?');
    expect(draft.to[0].address).toBe('ann@sender.test');
    expect(draft.text).toContain('Your download link is in your account.');
    expect((await admin.get('/api/threads?mailbox=all&view=drafts')).threads).toHaveLength(1);

    const [rule] = await admin.get('/api/admin/ai-drafts');
    expect(rule).toMatchObject({ lastStatus: 'ok', keyHint: '…1234', last30Days: { done: 1 } });
    expect(JSON.stringify(rule)).not.toContain('sk-ant-test-secret');
  });

  it('skips lists, no-reply senders, other mailboxes and disabled rules', async () => {
    const { id } = await admin.post('/api/admin/ai-drafts', claudeRule({ addresses: ['@example.com'] }));
    await deliver(email({ subject: 'News', extra: 'List-Unsubscribe: <https://news.test/u>' }), { from: 'news@sender.test', to: 'admin@example.com' });
    await deliver(email({ subject: 'Robot', from: 'no-reply@sender.test' }), { from: 'no-reply@sender.test', to: 'admin@example.com' });
    expect(calls).toHaveLength(0);

    const [rule] = await admin.get('/api/admin/ai-drafts');
    await admin.put(`/api/admin/ai-drafts/${id}`, { ...rule, addresses: ['other@example.com'], apiKey: '' });
    await deliver(email({ subject: 'Not mine' }), { from: 'ann@sender.test', to: 'admin@example.com' });
    expect(calls).toHaveLength(0);

    await admin.put(`/api/admin/ai-drafts/${id}`, { ...rule, addresses: [], enabled: false, apiKey: '' });
    await deliver(email({ subject: 'Disabled' }), { from: 'ann@sender.test', to: 'admin@example.com' });
    expect(calls).toHaveLength(0);
    // Editing without a new key kept the saved one.
    expect((await admin.get('/api/admin/ai-drafts'))[0].keyHint).toBe('…1234');
  });

  it('supports OpenAI-compatible APIs', async () => {
    await admin.post('/api/admin/ai-drafts', { provider: 'openai', model: 'some-model', baseUrl: 'https://oai.test/v1', apiKey: 'sk-openai-abcd' });
    await deliver(email({ subject: 'Hello' }), { from: 'ann@sender.test', to: 'admin@example.com' });
    expect(calls[0].url).toBe('https://oai.test/v1/chat/completions');
    expect(calls[0].headers.get('authorization')).toBe('Bearer sk-openai-abcd');
    const draft = (await threadOf('Hello')).messages.find((m: { status: string }) => m.status === 'draft');
    expect(draft.text).toContain('Hi from OpenAI.');
  });

  it('supports Mistral with its default API URL', async () => {
    await admin.post('/api/admin/ai-drafts', { provider: 'mistral', model: 'mistral-large-latest', apiKey: 'mistral-key-wxyz' });
    await deliver(email({ subject: 'Bonjour' }), { from: 'ann@sender.test', to: 'admin@example.com' });
    expect(calls[0].url).toBe('https://api.mistral.ai/v1/chat/completions');
    expect(calls[0].body.model).toBe('mistral-large-latest');
    expect(calls[0].headers.get('authorization')).toBe('Bearer mistral-key-wxyz');
    const draft = (await threadOf('Bonjour')).messages.find((m: { status: string }) => m.status === 'draft');
    expect(draft.text).toContain('Hi from Mistral.');
  });

  it('answers a no-reply sender only when the rule names it, to the address found in the message', async () => {
    await admin.post('/api/admin/ai-drafts', claudeRule({ name: 'Forms', senders: ['no-reply@forms.test'] }));
    claudeText = 'To: bob@customer.test\n\nHello Bob,\n\nThanks for your message.';
    await deliver(email({ subject: 'New contact form', from: 'Forms <no-reply@forms.test>', body: 'Name: Bob\nEmail: bob@customer.test\nMessage: Where is my file?' }), {
      from: 'no-reply@forms.test',
      to: 'admin@example.com',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].body.system).toContain('"To: address"');
    const draft = (await threadOf('New contact form')).messages.find((m: { status: string }) => m.status === 'draft');
    expect(draft.to.map((a: { address: string }) => a.address)).toEqual(['bob@customer.test']);
    expect(draft.text).toContain('Hello Bob,');
    expect(draft.text).not.toContain('To:');

    // A rule with senders ignores everyone else.
    await deliver(email({ subject: 'From a person' }), { from: 'ann@sender.test', to: 'admin@example.com' });
    expect(calls).toHaveLength(1);
  });

  it('leaves the recipient empty when no address is found for a no-reply sender', async () => {
    await admin.post('/api/admin/ai-drafts', claudeRule({ senders: ['@forms.test'] }));
    claudeText = 'Hello,\n\nThanks for your message.';
    await deliver(email({ subject: 'Form without email', from: 'no-reply@forms.test' }), { from: 'no-reply@forms.test', to: 'admin@example.com' });
    const draft = (await threadOf('Form without email')).messages.find((m: { status: string }) => m.status === 'draft');
    expect(draft.to).toEqual([]);
  });

  it('records failures and retries from the cron', async () => {
    await admin.post('/api/admin/ai-drafts', claudeRule());
    failWith = 401;
    await deliver(email({ subject: 'Retry me' }), { from: 'ann@sender.test', to: 'admin@example.com' });
    let [rule] = await admin.get('/api/admin/ai-drafts');
    expect(rule.lastStatus).toBe('error');
    expect(rule.lastError).toContain('refused the API key');

    failWith = null;
    await env.DB.prepare('UPDATE ai_draft_jobs SET updated_at = updated_at - 120000').run();
    await processAiDrafts(env);
    [rule] = await admin.get('/api/admin/ai-drafts');
    expect(rule.lastStatus).toBe('ok');
    expect((await threadOf('Retry me')).messages.some((m: { status: string }) => m.status === 'draft')).toBe(true);
  });

  it('does not draft when the thread already has a reply or draft', async () => {
    await admin.post('/api/admin/ai-drafts', claudeRule());
    failWith = 500;
    await deliver(email({ subject: 'Busy' }), { from: 'ann@sender.test', to: 'admin@example.com' });
    const detail = await threadOf('Busy');
    const boxes = await admin.get('/api/mailboxes');
    await admin.post('/api/drafts', { mailboxId: boxes[0].id, from: 'admin@example.com', to: [{ name: '', address: 'ann@sender.test' }], subject: 'Re: Busy', html: '<p>Mine</p>', replyToMessageId: detail.messages[0].id });
    failWith = null;
    calls = [];
    await env.DB.prepare('UPDATE ai_draft_jobs SET updated_at = updated_at - 120000').run();
    await processAiDrafts(env);
    expect(calls).toHaveLength(0);
    const job = await env.DB.prepare('SELECT status FROM ai_draft_jobs').first<{ status: string }>();
    expect(job?.status).toBe('skipped');
  });

  it('writes a test reply with the saved key', async () => {
    const { id } = await admin.post('/api/admin/ai-drafts', claudeRule());
    const r = await admin.post(`/api/admin/ai-drafts/test?id=${id}`, { ...claudeRule(), apiKey: '', sample: { body: 'Can I get a refund?' } });
    expect(r).toMatchObject({ ok: true, error: null });
    expect(r.reply).toContain('download link');
    expect(calls[0].headers.get('authorization')).toBe('Bearer sk-ant-test-secret-1234');
    const bad = await admin.request('POST', '/api/admin/ai-drafts', { ...claudeRule(), apiKey: '' });
    expect(bad.status).toBe(400);
  });
});
