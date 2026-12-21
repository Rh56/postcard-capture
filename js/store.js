// Upload queue (IndexedDB, survives closing the app) + GitHub contents API.

const DB = 'postcard-capture', STORE = 'queue';

function db() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'key' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

async function tx(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => res(req ? req.result : undefined);
    t.onerror = () => rej(t.error);
  });
}

export const queue = {
  add: (item) => tx('readwrite', (s) => s.put({ tries: 0, added: Date.now(), ...item })),
  remove: (key) => tx('readwrite', (s) => s.delete(key)),
  all: () => tx('readonly', (s) => s.getAll()),
  count: () => tx('readonly', (s) => s.count()),
};

function b64(blob) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(',')[1]);
    r.onerror = () => rej(r.error);
    r.readAsDataURL(blob);
  });
}

// The ID git gives a file, so we can tell whether GitHub already has this exact photo.
async function gitSha(base64) {
  const bin = atob(base64), head = new TextEncoder().encode(`blob ${bin.length}\0`);
  const all = new Uint8Array(head.length + bin.length);
  all.set(head);
  for (let i = 0; i < bin.length; i++) all[head.length + i] = bin.charCodeAt(i);
  return [...new Uint8Array(await crypto.subtle.digest('SHA-1', all))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export class GitHub {
  constructor({ owner, repo, branch = 'main', token }) {
    Object.assign(this, { owner, repo, branch: branch || 'main', token });
  }
  get ok() { return !!(this.owner && this.repo && this.token); }
  url(path) { return `https://api.github.com/repos/${this.owner}/${this.repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}`; }
  async req(method, url, body) {
    const r = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/vnd.github+json' },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
    let j = null; try { j = await r.json(); } catch {}
    return { status: r.status, json: j };
  }
  async test() {
    const r = await this.req('GET', `https://api.github.com/repos/${this.owner}/${this.repo}`);
    if (r.status !== 200) return { ok: false, msg: r.status === 404 ? 'Repo not found (or the token has no access to it)' : r.status === 401 ? 'Token rejected' : `GitHub said ${r.status}` };
    if (!r.json.permissions?.push) return { ok: false, msg: 'Token can read but not write: give it Contents: Read and write' };
    return { ok: true, msg: `Connected to ${r.json.full_name}${r.json.private ? ' (private)' : ' — WARNING: this repo is public'}` };
  }
  async list(path) {
    const r = await this.req('GET', this.url(path) + `?ref=${this.branch}`);
    return r.status === 200 && Array.isArray(r.json) ? r.json.map((e) => e.name) : [];
  }
  async sha(path) {
    const r = await this.req('GET', this.url(path) + `?ref=${this.branch}`);
    return r.status === 200 ? r.json.sha : null;
  }
  async put(path, content, message, overwrite) {
    const body = { message, content, branch: this.branch };
    if (overwrite) { const s = await this.sha(path); if (s) body.sha = s; }
    const r = await this.req('PUT', this.url(path), body);
    if (r.status === 200 || r.status === 201) return 'ok';
    if (r.status === 422 && !overwrite) {
      // Something already has this name. Only call it done if it is this exact photo (an earlier
      // try landed); otherwise keep ours on the phone and say so, never drop it.
      const there = await this.sha(path);
      if (there && there === await gitSha(content)) return 'ok';
      if (there) throw new Error(`${path.split('/')[2]} is already used by another card. Photos are safe on the phone.`);
    }
    if (r.status === 409) return 'retry';
    if (r.status === 401) return 'auth';
    throw new Error(`${r.status} ${r.json?.message || ''}`);
  }
}

// Drains the queue one file at a time (parallel writes to one branch conflict).
export class Uploader {
  constructor(getGitHub, onChange) {
    this.getGitHub = getGitHub; this.onChange = onChange;
    this.busy = false; this.error = null; this.done = 0;
    setInterval(() => this.kick(), 4000);
    addEventListener('online', () => this.kick());
  }
  async kick() {
    if (this.busy) return;
    const gh = this.getGitHub();
    if (!gh.ok || !navigator.onLine) { this.onChange?.(); return; }
    this.busy = true;
    try {
      for (;;) {
        const items = (await queue.all()).sort((a, b) => a.added - b.added);
        if (!items.length) break;
        const it = items[0];
        const content = it.blob ? await b64(it.blob) : btoa(unescape(encodeURIComponent(it.text)));
        let res;
        try { res = await gh.put(it.path, content, `capture ${it.path}`, it.overwrite); }
        catch (e) { res = 'err'; this.error = e.message; }
        if (res === 'ok') { await queue.remove(it.key); this.done++; this.error = null; }
        else if (res === 'auth') { this.error = 'GitHub token rejected: check Settings'; break; }
        else { await new Promise((r) => setTimeout(r, 1500)); if (res === 'err') break; }
        this.onChange?.();
      }
    } finally { this.busy = false; this.onChange?.(); }
  }
}
