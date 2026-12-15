import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type PointerEvent as ReactPointerEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import type { Session } from "@supabase/supabase-js";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Placeholder from "@tiptap/extension-placeholder";
import {
  deleteEmptyDoc,
  deleteForever,
  emptyTrash,
  fetchMyProfile,
  listDocs,
  listTrash,
  loadDoc,
  loadTrashedDoc,
  renameTag,
  saveDoc,
  setDocTag as saveDocTag,
  supabase,
  trashDoc,
  untrashDoc,
  type Doc,
  type DocSummary,
  type Mode,
  type Profile,
  type TrashedDoc,
} from "./supabase";

const DEBOUNCE_MS = 1000;
const UNDO_MS = 5000;

/** Anteckningar som just slängts. Editorn sparar inte en anteckning härifrån, så den inte skrivs tillbaka efter att den slängts. */
const trashedIds = new Set<string>();

const trashedWhen = (iso: string) =>
  new Date(iso).toLocaleString("sv-SE", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
type Status = "idle" | "dirty" | "saving" | "saved" | "error" | "offline";

const newDoc = (id: string): Doc => ({
  id,
  title: "Namnlöst",
  content_html: "",
  content_text: "",
  mode: "plain",
  tag: null,
});

const timeAgo = (iso: string) => {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return "Nyss";
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} tim`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)} d`;
  return new Date(iso).toLocaleDateString("sv-SE", { day: "numeric", month: "short" });
};

const textToHtml = (t: string) =>
  t
    .split("\n")
    .map((l) => `<p>${l.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</p>`)
    .join("");

// --- Läsläge: en webbadress blir artikelns rena text (hämtas av /api/artikel) ---
const linkOnly = (t: string) => {
  const v = t.trim();
  return /^https?:\/\/\S+$/i.test(v) ? v : null;
};
/** Hämtade artiklar får den här taggen och ligger i mappen Artiklar högst upp i listan. */
const ARTICLE_TAG = "Artiklar";
type Article = { title: string; text: string; url: string; site: string; byline: string | null };

/** url: hämta sidan. { url, html }: sidan som den redan syns i den inloggade webbläsaren (bokmärket "Till txt"). */
async function fetchArticle(source: string | { url: string; html: string }): Promise<Article> {
  const token = (await supabase?.auth.getSession())?.data.session?.access_token;
  const res = await fetch("/api/artikel", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token ?? ""}` },
    body: JSON.stringify(typeof source === "string" ? { url: source } : source),
  });
  const j = await res.json().catch(() => ({ error: "Kunde inte hämta artikeln" }));
  if (!res.ok) throw new Error(j.error || "Kunde inte hämta artikeln");
  return j as Article;
}

/** Artikeltexten som den sparas: ev. skribent först, källan sist. */
const articleBody = (a: Article) => `${a.byline ? `${a.byline}\n\n` : ""}${a.text}\n\nKälla: ${a.site} – ${a.url}`;

// --- Google Docs: skapa ett Google-dokument av texten (bara filer appen själv skapar, scope drive.file) ---
const GOOGLE_CLIENT_ID = "638600593062-cgmp90hkg5aal05g3nvpng2ggnapipp6.apps.googleusercontent.com";
type GTokenResponse = { access_token?: string; expires_in?: number; error?: string };
type GTokenClient = { requestAccessToken: (o?: { prompt?: string }) => void; callback: (r: GTokenResponse) => void };
type GWindow = Window & {
  google?: { accounts: { oauth2: { initTokenClient: (c: object) => GTokenClient } } };
};
let gisLoading: Promise<void> | null = null;
const loadGis = () =>
  (gisLoading ??= new Promise<void>((resolve, reject) => {
    if ((window as GWindow).google?.accounts) return resolve();
    const el = document.createElement("script");
    el.src = "https://accounts.google.com/gsi/client";
    el.async = true;
    el.onload = () => resolve();
    el.onerror = () => {
      gisLoading = null;
      reject(new Error("Kunde inte ladda Google"));
    };
    document.head.appendChild(el);
  }));
let gToken: { value: string; until: number } | null = null;
let gClient: GTokenClient | null = null;

/** Ger en giltig Google-nyckel. Måste anropas direkt från ett klick (Google öppnar annars inte sitt fönster). */
function googleToken(): Promise<string> {
  if (gToken && gToken.until > Date.now() + 60_000) return Promise.resolve(gToken.value);
  const g = (window as GWindow).google;
  if (!g) return Promise.reject(new Error("Google är inte laddat än"));
  return new Promise((resolve, reject) => {
    const onToken = (r: GTokenResponse) => {
      if (!r.access_token) return reject(new Error(r.error || "Inget svar från Google"));
      gToken = { value: r.access_token, until: Date.now() + (r.expires_in ?? 3600) * 1000 };
      resolve(r.access_token);
    };
    gClient ??= g.accounts.oauth2.initTokenClient({
      client_id: GOOGLE_CLIENT_ID,
      scope: "https://www.googleapis.com/auth/drive.file",
      callback: onToken,
      error_callback: (e: { type?: string }) => reject(new Error(e.type || "Avbrutet")),
    });
    gClient.callback = onToken;
    gClient.requestAccessToken({ prompt: "" });
  });
}

async function createGoogleDoc(title: string, html: string): Promise<string> {
  const token = await googleToken();
  const boundary = "txt" + Math.random().toString(36).slice(2);
  const meta = { name: title, mimeType: "application/vnd.google-apps.document" };
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n` +
    `--${boundary}\r\nContent-Type: text/html; charset=UTF-8\r\n\r\n<html><body>${html}</body></html>\r\n--${boundary}--`;
  const res = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": `multipart/related; boundary=${boundary}` },
    body,
  });
  if (res.status === 401) gToken = null;
  if (!res.ok) throw new Error(`Google svarade ${res.status}`);
  const data = (await res.json()) as { id: string; webViewLink?: string };
  return data.webViewLink ?? `https://docs.google.com/document/d/${data.id}/edit`;
}

/** Namn från innehållet: första raden med text, högst ca 50 tecken. */
const titleFromText = (t: string) => {
  const line = t.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).find(Boolean) ?? "";
  if (line.length <= 50) return line || "Namnlöst";
  const cut = line.slice(0, 50);
  return `${cut.slice(0, cut.lastIndexOf(" ") > 20 ? cut.lastIndexOf(" ") : 50)}…`;
};

/** Minnas filhandtag (File System Access API) per dokument-id under sessionen, så "spara" kan skriva tillbaka utan att fråga igen. */
const fileHandles = new Map<string, FileSystemFileHandle>();

async function saveTextToFile(docId: string, title: string, text: string): Promise<"handle" | "download"> {
  const w = window as unknown as {
    showSaveFilePicker?: (opts: unknown) => Promise<FileSystemFileHandle>;
  };
  const existing = fileHandles.get(docId);
  if (existing) {
    const writable = await existing.createWritable();
    await writable.write(text);
    await writable.close();
    return "handle";
  }
  if (w.showSaveFilePicker) {
    try {
      const handle = await w.showSaveFilePicker({
        suggestedName: `${title || "Namnlöst"}.txt`,
        types: [{ description: "Textfil", accept: { "text/plain": [".txt"] } }],
      });
      const writable = await handle.createWritable();
      await writable.write(text);
      await writable.close();
      fileHandles.set(docId, handle);
      return "handle";
    } catch (err) {
      if ((err as Error).name === "AbortError") throw err;
      // API tillgängligt men misslyckades (t.ex. iPadOS-begränsning) – fall tillbaka på nedladdning.
    }
  }
  const blob = new Blob([text], { type: "text/plain" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${title || "Namnlöst"}.txt`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  return "download";
}

/**
 * Dator (File System Access API finns) -> riktig "Spara som"-dialog där man väljer mapp.
 * Dator utan sådan dialog -> nedladdning (webbläsaren frågar var filen ska sparas om det är påslaget).
 * Mobil (ingen sådan dialog i webbläsaren) -> delningsmenyn ger t.ex. "Spara i Drive" / "Spara i Filer".
 */
async function saveOrShareText(docId: string, title: string, text: string): Promise<"shared" | "handle" | "download"> {
  const w = window as unknown as { showSaveFilePicker?: unknown };
  if (fileHandles.has(docId) || w.showSaveFilePicker) {
    return saveTextToFile(docId, title, text);
  }
  // Dator utan spara-dialog (t.ex. Brave, Safari) -> vanlig nedladdning, inte Apples delningsmeny.
  if (!window.matchMedia("(pointer: coarse)").matches) {
    return saveTextToFile(docId, title, text);
  }
  const filename = `${title || "Namnlöst"}.txt`;
  const nav = navigator as Navigator & { canShare?: (data?: { files?: File[] }) => boolean };
  if (nav.canShare) {
    const file = new File([text], filename, { type: "text/plain" });
    if (nav.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file] });
        return "shared";
      } catch (err) {
        if ((err as Error).name === "AbortError") throw err;
        // delning misslyckades av annan anledning – fall tillbaka på fil-sparning
      }
    }
  }
  return saveTextToFile(docId, title, text);
}

/** Egen rullgardinsmeny – till skillnad från <select> märks det när man väljer samma sak igen (då avmarkeras den). */
function PickMenu({
  className,
  label,
  on,
  ariaLabel,
  children,
}: {
  className: string;
  label: string;
  on: boolean;
  ariaLabel: string;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className={`pick ${className}-wrap`} ref={wrap}>
      <button
        type="button"
        className={`${className} ${on ? "on" : ""}`}
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={ariaLabel}
      >
        {label}
      </button>
      {open && (
        <div className="pick-menu" role="menu">
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}

function PickItem({ selected, onClick, children }: { selected?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" role="menuitemradio" aria-checked={!!selected} className={selected ? "sel" : ""} onClick={onClick}>
      <span className="pick-check">{selected ? "✓" : ""}</span>
      {children}
    </button>
  );
}

export function App() {
  const [session, setSession] = useState<Session | null | undefined>(supabase ? undefined : null);
  const [profile, setProfile] = useState<Profile | null | undefined>(undefined);

  useEffect(() => {
    if (!supabase) return;
    supabase.auth.getSession().then(({ data }) => setSession(data.session));
    const { data } = supabase.auth.onAuthStateChange((_e, s) => setSession(s));
    return () => data.subscription.unsubscribe();
  }, []);

  useEffect(() => {
    if (!session) {
      setProfile(session === null ? null : undefined);
      return;
    }
    setProfile(undefined);
    fetchMyProfile(session.user.id)
      .then(setProfile)
      .catch(() => setProfile(null));
  }, [session]);

  if (session === undefined || (session && profile === undefined)) {
    return <div className="auth-loading">Laddar…</div>;
  }
  if (!session) return <SignIn />;
  if (!profile?.approved) return <PendingApproval />;
  return <Shell />;
}

function SignIn() {
  const [mode, setMode] = useState<"in" | "up">("in");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!supabase) return;
    setLoading(true);
    setError("");
    setNotice("");
    try {
      if (mode === "up") {
        const { data, error } = await supabase.auth.signUp({ email, password });
        if (error) throw error;
        if (!data.session) setNotice("Konto skapat. Kolla din mejl för att bekräfta kontot.");
      } else {
        const { error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) throw error;
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="auth">
      <form className="auth-card" onSubmit={submit}>
        <h1>.txt</h1>
        <input
          type="email"
          required
          autoComplete="email"
          placeholder="E-post"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <input
          type="password"
          required
          minLength={6}
          autoComplete={mode === "up" ? "new-password" : "current-password"}
          placeholder="Lösenord"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        {error && <p className="auth-error">{error}</p>}
        {notice && <p className="auth-notice">{notice}</p>}
        <button type="submit" disabled={loading}>
          {loading ? "Ett ögonblick…" : mode === "up" ? "Skapa konto" : "Logga in"}
        </button>
        <button type="button" className="auth-switch" onClick={() => setMode((m) => (m === "up" ? "in" : "up"))}>
          {mode === "up" ? "Har du redan ett konto? Logga in" : "Inget konto än? Skapa ett"}
        </button>
      </form>
    </div>
  );
}

function PendingApproval() {
  return (
    <div className="auth">
      <div className="auth-card">
        <h1>Väntar på godkännande</h1>
        <p>Kontot är skapat men måste godkännas innan du kan använda appen.</p>
        <button type="button" onClick={() => void supabase?.auth.signOut()}>
          Logga ut
        </button>
      </div>
    </div>
  );
}

function Shell() {
  const [docs, setDocs] = useState<DocSummary[] | undefined>(undefined);
  const [activeId, setActiveId] = useState<string>(() => crypto.randomUUID());
  const [showList, setShowList] = useState(false);
  const [query, setQuery] = useState("");
  const [tagFilter, setTagFilter] = useState("");
  const docsRef = useRef<DocSummary[] | undefined>(undefined);
  useEffect(() => {
    docsRef.current = docs;
  }, [docs]);

  useEffect(() => {
    if (!supabase) {
      setDocs([]);
      return;
    }
    listDocs()
      .then(setDocs)
      .catch(() => setDocs([]));
  }, []);

  const importNote = useCallback(async (text: string, name: string, handle?: FileSystemFileHandle, asTag?: string) => {
    if (!supabase) return;
    const title = name.replace(/\.txt$/i, "") || "Namnlöst";
    // Samma filnamn delat igen -> uppdatera den anteckningen istället för att skapa en till kopia.
    const existing = docsRef.current?.find((d) => d.title === title);
    const id = existing?.id ?? crypto.randomUUID();
    const tag = asTag ?? existing?.tag ?? null;
    const full: Doc = { id, title, content_html: textToHtml(text), content_text: text, mode: "plain", tag };
    await saveDoc(full);
    if (handle) fileHandles.set(id, handle);
    setDocs((prev) => [
      { id, title, content_text: text, mode: "plain", tag, updated_at: new Date().toISOString() },
      ...(prev ?? []).filter((d) => d.id !== id),
    ]);
    setActiveId(id);
    setShowList(false);
  }, []);

  // Android: fil öppnad via "Öppna med" (file_handlers).
  useEffect(() => {
    const w = window as unknown as {
      launchQueue?: { setConsumer: (cb: (p: { files: FileSystemFileHandle[] }) => void) => void };
    };
    w.launchQueue?.setConsumer(async (launchParams) => {
      for (const handle of launchParams.files) {
        try {
          const file = await handle.getFile();
          await importNote(await file.text(), file.name, handle);
        } catch {
          // ignorera filer som inte kunde läsas
        }
      }
    });
  }, [importNote]);

  // Android: fil delad via delningsmenyn (share_target, hanterad av service workern).
  useEffect(() => {
    if (new URLSearchParams(location.search).get("shared") !== "1") return;
    window.history.replaceState(null, "", location.pathname);
    (async () => {
      try {
        const cache = await caches.open("textedit-share");
        const res = await cache.match("/__shared-file");
        if (!res) return;
        const name = res.headers.get("X-File-Name") || "Delad text.txt";
        const text = await res.text();
        await cache.delete("/__shared-file");
        // Delad webbsida från Chrome: hämta artikelns text i stället för bara länken.
        const link = res.headers.get("X-Kind") === "file" ? null : (text.match(/https?:\/\/\S+/i)?.[0] ?? null);
        if (link && text.length < 600) {
          try {
            const a = await fetchArticle(link);
            await importNote(articleBody(a), a.title, undefined, ARTICLE_TAG);
            return;
          } catch {
            // gick inte att hämta artikeln – spara det som delades, som förut
          }
        }
        await importNote(text, name);
      } catch {
        // tyst fel – delningen misslyckades, inget att visa
      }
    })();
  }, [importNote]);

  // Bokmärket "Till txt": artikelsidan öppnar appen och skickar sin sida hit, så betalda artiklar
  // du är inloggad på kommer med. Appen säger "txt-redo" till sidan som öppnade den och väntar på sidan.
  useEffect(() => {
    const opener = window.opener as Window | null;
    if (new URLSearchParams(location.search).get("hamta") !== "1" || !opener) return;
    const onMsg = async (e: MessageEvent) => {
      const d = e.data as { typ?: string; html?: string; url?: string } | null;
      if (e.source !== opener || d?.typ !== "txt-artikel" || typeof d.html !== "string" || typeof d.url !== "string") return;
      window.removeEventListener("message", onMsg);
      window.history.replaceState(null, "", location.pathname);
      try {
        const a = await fetchArticle({ url: d.url, html: d.html });
        await importNote(articleBody(a), a.title, undefined, ARTICLE_TAG);
      } catch (err) {
        window.alert((err as Error).message || "Kunde inte hämta artikeln");
      }
    };
    window.addEventListener("message", onMsg);
    opener.postMessage("txt-redo", "*");
    return () => window.removeEventListener("message", onMsg);
  }, [importNote]);

  const onNew = () => {
    setActiveId(crypto.randomUUID());
    setShowList(false);
  };

  // Markerade texter för att slå ihop, i den ordning de markerades.
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [menu, setMenu] = useState<{ x: number; y: number; id: string } | null>(null);
  const [mergeMsg, setMergeMsg] = useState("");
  const selecting = selectMode || selected.length > 0;
  const toggleSelected = (id: string) =>
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  const stopSelecting = () => {
    setSelected([]);
    setSelectMode(false);
    setMenu(null);
  };

  useEffect(() => {
    if (!selecting && !menu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (menu) setMenu(null);
        else stopSelecting();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [selecting, menu]);

  useEffect(() => {
    if (!menu) return;
    const close = (e: PointerEvent) => {
      if (!(e.target as HTMLElement).closest(".ctx-menu")) setMenu(null);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [menu]);

  // Slå ihop: en ny text med varje texts rubrik och innehåll, i markeringsordning. Originalen ligger kvar.
  const onMerge = async (ids: string[]) => {
    setMenu(null);
    const parts = ids.map((id) => docs?.find((d) => d.id === id)).filter((d): d is DocSummary => !!d);
    if (parts.length < 2 || !supabase) return;
    const text = parts.map((d) => `${d.title || "Namnlöst"}\n\n${d.content_text.trim()}`).join("\n\n\n");
    const title = `${parts[0].title || "Namnlöst"} (sammanslagen)`;
    const tags = [...new Set(parts.map((d) => d.tag))];
    const tag = tags.length === 1 ? tags[0] : null;
    const id = crypto.randomUUID();
    try {
      await saveDoc({ id, title, content_html: textToHtml(text), content_text: text, mode: "plain", tag });
    } catch {
      setMergeMsg("Kunde inte slå ihop");
      window.setTimeout(() => setMergeMsg(""), 2400);
      return;
    }
    setDocs((prev) => [
      { id, title, content_text: text, mode: "plain", tag, updated_at: new Date().toISOString() },
      ...(prev ?? []),
    ]);
    stopSelecting();
    setActiveId(id);
    setShowList(false);
  };

  // Senast ändrade texten (inte den som är öppen nu), för knappen "Senast".
  const latest = docs?.find((d) => d.id !== activeId && d.content_text.trim());

  const onSelect = (id: string) => {
    setActiveId(id);
    setShowList(false);
  };

  const onSaved = useCallback((summary: DocSummary) => {
    setDocs((prev) => [summary, ...(prev ?? []).filter((d) => d.id !== summary.id)]);
  }, []);

  // Flytta till mapp: dra en text till en mapp så får den mappens tagg. Till "Alla texter" = ur mappen.
  const [tagPush, setTagPush] = useState<{ id: string; tag: string | null; n: number } | null>(null);
  const moveToFolder = useCallback(async (id: string, tag: string | null) => {
    setMenu(null);
    const before = docsRef.current?.find((d) => d.id === id);
    if (!before || before.tag === tag) return;
    setDocs((prev) => (prev ?? []).map((d) => (d.id === id ? { ...d, tag } : d)));
    setTagPush((p) => ({ id, tag, n: (p?.n ?? 0) + 1 }));
    try {
      await saveDocTag(id, tag);
    } catch {
      setDocs((prev) => (prev ?? []).map((d) => (d.id === id ? { ...d, tag: before.tag } : d)));
      setTagPush((p) => ({ id, tag: before.tag, n: (p?.n ?? 0) + 1 }));
    }
  }, []);

  type Moving = { id: string; title: string; sx: number; sy: number; x: number; y: number; touch: boolean; moved: boolean };
  const [moving, setMoving] = useState<Moving | null>(null);
  const [dropOn, setDropOn] = useState<string | null | undefined>(undefined);
  const movingRef = useRef<Moving | null>(null);
  const startMove = (id: string, x: number, y: number, touch: boolean) => {
    const d = docsRef.current?.find((x) => x.id === id);
    const m = { id, title: d?.title || "Namnlöst", sx: x, sy: y, x, y, touch, moved: !touch };
    movingRef.current = m;
    setMoving(m);
  };
  useEffect(() => {
    if (!moving) return;
    // undefined = inte över någon mapp, null = över "Alla texter", text = över den mappen
    const target = (x: number, y: number): string | null | undefined => {
      const el = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-drop]");
      if (!el) return undefined;
      return el.dataset.drop || null;
    };
    const move = (x: number, y: number) => {
      const m = movingRef.current;
      if (!m) return;
      const next = { ...m, x, y, moved: m.moved || Math.hypot(x - m.sx, y - m.sy) > 10 };
      movingRef.current = next;
      setMoving(next);
      setDropOn(target(x, y));
    };
    const finish = (x: number, y: number, cancelled = false) => {
      const m = movingRef.current;
      movingRef.current = null;
      setMoving(null);
      setDropOn(undefined);
      if (!m || cancelled) return;
      // Fingret hölls kvar utan att dra: visa menyn som förut.
      if (m.touch && !m.moved) {
        setMenu({ x: m.sx, y: m.sy, id: m.id });
        return;
      }
      const t = target(x, y);
      if (t !== undefined) void moveToFolder(m.id, t);
    };
    const onPMove = (e: PointerEvent) => e.pointerType === "mouse" && move(e.clientX, e.clientY);
    const onPUp = (e: PointerEvent) => e.pointerType === "mouse" && finish(e.clientX, e.clientY);
    const onTMove = (e: TouchEvent) => {
      e.preventDefault(); // listan ska inte scrolla medan man drar
      const t = e.touches[0];
      if (t) move(t.clientX, t.clientY);
    };
    const onTEnd = (e: TouchEvent) => {
      const t = e.changedTouches[0];
      finish(t?.clientX ?? 0, t?.clientY ?? 0, e.type === "touchcancel" && !!movingRef.current?.moved);
    };
    document.addEventListener("pointermove", onPMove);
    document.addEventListener("pointerup", onPUp);
    document.addEventListener("touchmove", onTMove, { passive: false });
    document.addEventListener("touchend", onTEnd);
    document.addEventListener("touchcancel", onTEnd);
    return () => {
      document.removeEventListener("pointermove", onPMove);
      document.removeEventListener("pointerup", onPUp);
      document.removeEventListener("touchmove", onTMove);
      document.removeEventListener("touchend", onTEnd);
      document.removeEventListener("touchcancel", onTEnd);
    };
  }, [moving !== null, moveToFolder]); // eslint-disable-line react-hooks/exhaustive-deps

  const onRenameTag = useCallback(async (from: string, to: string) => {
    await renameTag(from, to);
    setDocs((prev) => (prev ?? []).map((d) => (d.tag === from ? { ...d, tag: to } : d)));
  }, []);

  const onEmptied = useCallback((id: string) => {
    setDocs((prev) => (prev ?? []).filter((d) => d.id !== id));
  }, []);

  // Toasten efter Släng: visas i exakt fem sekunder. Slängs en till under tiden ersätts den av en ny toast.
  const [toast, setToast] = useState<{ summary: DocSummary; key: number } | null>(null);
  const undoTimer = useRef<number | undefined>(undefined);
  const closeToast = useCallback(() => {
    window.clearTimeout(undoTimer.current);
    setToast(null);
  }, []);

  // Papperskorgen visas i sidofältet; en slängd anteckning kan läsas (inte redigeras) i stora fältet.
  const [view, setView] = useState<"notes" | "trash">("notes");
  const [trash, setTrash] = useState<TrashedDoc[] | undefined>(undefined);
  const [trashOpenId, setTrashOpenId] = useState<string | null>(null);
  const [trashMsg, setTrashMsg] = useState("");
  const flashTrash = (m: string) => {
    setTrashMsg(m);
    window.setTimeout(() => setTrashMsg(""), 2800);
  };

  const onDelete = useCallback(
    async (id: string) => {
      const summary = docsRef.current?.find((d) => d.id === id);
      if (!summary) return;
      trashedIds.add(id);
      try {
        await trashDoc(id);
      } catch {
        trashedIds.delete(id);
        return;
      }
      fileHandles.delete(id);
      setDocs((prev) => (prev ?? []).filter((d) => d.id !== id));
      if (id === activeId) {
        // Visa nästa senaste anteckning, inte en tom sida.
        const next = docsRef.current?.find((d) => d.id !== id);
        setActiveId(next?.id ?? crypto.randomUUID());
        setShowList(false);
      }
      window.clearTimeout(undoTimer.current);
      setToast({ summary, key: Date.now() });
      undoTimer.current = window.setTimeout(() => setToast(null), UNDO_MS);
    },
    [activeId],
  );

  /** Lägg tillbaka en anteckning i listan, på sin gamla plats (sorterat på senast ändrad). */
  const putBack = (summary: DocSummary) => {
    trashedIds.delete(summary.id);
    setDocs((prev) =>
      [...(prev ?? []).filter((d) => d.id !== summary.id), summary].sort((a, b) => b.updated_at.localeCompare(a.updated_at)),
    );
  };

  const onUndo = async () => {
    if (!toast) return;
    const { summary } = toast;
    closeToast();
    try {
      await untrashDoc(summary.id);
    } catch {
      return;
    }
    putBack(summary);
    setActiveId(summary.id);
    setShowList(false);
  };

  const openTrash = () => {
    stopSelecting();
    setView("trash");
    setTrash(undefined);
    setTrashOpenId(null);
    listTrash()
      .then(setTrash)
      .catch(() => setTrash([]));
  };

  const closeTrash = () => {
    setView("notes");
    setTrashOpenId(null);
  };

  const onRestore = async (t: TrashedDoc) => {
    try {
      await untrashDoc(t.id);
    } catch {
      flashTrash("Kunde inte återställa");
      return;
    }
    if (toast?.summary.id === t.id) closeToast();
    setTrash((prev) => (prev ?? []).filter((d) => d.id !== t.id));
    const { deleted_at: _gone, ...summary } = t;
    putBack(summary);
    if (trashOpenId === t.id) setTrashOpenId(null);
  };

  const onDeleteForever = async (t: TrashedDoc) => {
    if (!window.confirm(`Radera "${t.title || "Namnlöst"}" permanent? Det går inte att ångra.`)) return;
    try {
      await deleteForever(t.id);
    } catch {
      flashTrash("Kunde inte radera");
      return;
    }
    if (toast?.summary.id === t.id) closeToast();
    trashedIds.delete(t.id);
    setTrash((prev) => (prev ?? []).filter((d) => d.id !== t.id));
    if (trashOpenId === t.id) setTrashOpenId(null);
  };

  const onEmptyTrash = async () => {
    const n = trash?.length ?? 0;
    if (!n) return;
    const what = n === 1 ? "1 anteckning" : `${n} anteckningar`;
    if (!window.confirm(`Töm papperskorgen? ${what} raderas permanent. Det går inte att ångra.`)) return;
    try {
      await emptyTrash();
    } catch {
      flashTrash("Kunde inte tömma papperskorgen");
      return;
    }
    closeToast();
    trashedIds.clear();
    setTrash([]);
    setTrashOpenId(null);
  };

  const allTags = [...new Set((docs ?? []).map((d) => d.tag).filter((t): t is string => !!t))].sort((a, b) =>
    a.localeCompare(b, "sv"),
  );

  const q = query.trim().toLowerCase();
  const activeTag = allTags.includes(tagFilter) ? tagFilter : "";
  // Mappar: en tagg som finns på två texter eller fler blir en mapp högst upp i listan (Artiklar redan från en).
  // Texterna i en mapp syns inte bland de vanliga texterna, men hittas när man söker.
  const tagCounts = new Map<string, number>();
  for (const d of docs ?? []) if (d.tag) tagCounts.set(d.tag, (tagCounts.get(d.tag) ?? 0) + 1);
  const folders = [...tagCounts]
    .filter(([t, n]) => n >= 2 || t === ARTICLE_TAG)
    .sort(([a], [b]) => (a === ARTICLE_TAG ? -1 : b === ARTICLE_TAG ? 1 : a.localeCompare(b, "sv")));
  const folderTags = new Set(folders.map(([t]) => t));
  const filteredDocs = (docs ?? []).filter(
    (d) =>
      (activeTag ? d.tag === activeTag : q || !d.tag || !folderTags.has(d.tag)) &&
      (!q ||
        d.title.toLowerCase().includes(q) ||
        d.content_text.toLowerCase().includes(q) ||
        !!d.tag?.toLowerCase().includes(q)),
  );

  return (
    <div className="shell">
      <aside className={`sidebar ${showList ? "open" : ""}`}>
        <div className="sidebar-head">
          <div className="brand">
            <img src="/favicon-32.png" alt="" className="brand-icon" />
            <span className="brand-word">.txt</span>
          </div>
          <div className="head-actions">
          <button
            type="button"
            className={`new-note merge-btn ${selecting ? "on" : ""}`}
            onClick={() => (selecting ? stopSelecting() : setSelectMode(true))}
            aria-label="Markera texter att slå ihop"
            title="Slå ihop texter"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M6 4v5a6 6 0 0 0 6 6M18 4v5a6 6 0 0 1-6 6v5M9 17l3 3 3-3" />
            </svg>
          </button>
          <button type="button" className="new-note" onClick={onNew} aria-label="Ny anteckning" title="Ny anteckning">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>
          </div>
        </div>
        {view === "trash" ? (
          <TrashPanel
            trash={trash}
            openId={trashOpenId}
            msg={trashMsg}
            onClose={closeTrash}
            onOpen={(id) => {
              setTrashOpenId(id);
              setShowList(false);
            }}
            onRestore={(t) => void onRestore(t)}
            onDeleteForever={(t) => void onDeleteForever(t)}
            onEmpty={() => void onEmptyTrash()}
          />
        ) : (
        <>
        <div className="search-wrap">
          <input
            type="search"
            className="search"
            placeholder="Sök"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Sök bland anteckningar"
          />
          {allTags.length > 0 && (
            <PickMenu
              className="search-tag"
              label={activeTag || "Alla taggar"}
              on={!!activeTag}
              ariaLabel="Visa bara anteckningar med tagg"
            >
              {(close) =>
                allTags.map((t) => (
                  <PickItem
                    key={t}
                    selected={t === activeTag}
                    onClick={() => {
                      setTagFilter(t === activeTag ? "" : t);
                      close();
                    }}
                  >
                    {t}
                  </PickItem>
                ))
              }
            </PickMenu>
          )}
        </div>
        <div className="notes">
          {!q && activeTag && (
            <button
              type="button"
              className={`folder-row back ${moving && dropOn === null ? "drop" : ""}`}
              data-drop=""
              onClick={() => setTagFilter("")}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M15 5l-7 7 7 7" />
              </svg>
              <span className="folder-name">Alla texter</span>
            </button>
          )}
          {!q &&
            !activeTag &&
            folders.map(([t, n]) => (
              <button
                key={t}
                type="button"
                className={`folder-row ${moving && dropOn === t ? "drop" : ""}`}
                data-drop={t}
                onClick={() => setTagFilter(t)}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                </svg>
                <span className="folder-name">{t}</span>
                <span className="folder-count">{n}</span>
              </button>
            ))}
          {docs === undefined && <div className="notes-empty">Laddar…</div>}
          {docs?.length === 0 && <div className="notes-empty">Inga anteckningar än</div>}
          {docs && docs.length > 0 && filteredDocs.length === 0 && (q || activeTag) && (
            <div className="notes-empty">{q ? `Inga träffar på "${query}"` : "Inga anteckningar med den taggen"}</div>
          )}
          {filteredDocs.map((d) => (
            <NoteRow
              key={d.id}
              d={d}
              active={d.id === activeId && !selecting}
              mark={selected.indexOf(d.id) + 1}
              onSelect={(e) => {
                if (selecting || e.metaKey || e.ctrlKey || e.shiftKey) toggleSelected(d.id);
                else onSelect(d.id);
              }}
              onMenu={(x, y) => setMenu({ x, y, id: d.id })}
              onMoveStart={(x, y, touch) => startMove(d.id, x, y, touch)}
              onDelete={() => onDelete(d.id)}
              onTrash={() => onDelete(d.id)}
            />
          ))}
        </div>
        {selecting && (
          <div className="merge-bar">
            <span className="merge-count">
              {mergeMsg || (selected.length === 0 ? "Tryck på texter att slå ihop" : `${selected.length} markerade`)}
            </span>
            <button type="button" className="merge-cancel" onClick={stopSelecting}>
              Avbryt
            </button>
            <button type="button" className="merge-go" disabled={selected.length < 2} onClick={() => void onMerge(selected)}>
              Slå ihop
            </button>
          </div>
        )}
        {moving?.moved && (
          <div className="move-ghost" style={{ left: moving.x + 12, top: moving.y + 12 }}>
            {dropOn === undefined ? moving.title : dropOn === null ? "Ta ur mappen" : `Till ${dropOn}`}
          </div>
        )}
        {menu && (
          <div className="ctx-menu" role="menu" style={{ left: Math.min(menu.x, window.innerWidth - 230), top: Math.min(menu.y, window.innerHeight - 150 - 40 * folders.length) }}>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                toggleSelected(menu.id);
                setMenu(null);
              }}
            >
              {selected.includes(menu.id) ? "Avmarkera" : "Markera"}
            </button>
            {(() => {
              const ids = selected.includes(menu.id) ? selected : [...selected, menu.id];
              return ids.length >= 2 ? (
                <button type="button" role="menuitem" onClick={() => void onMerge(ids)}>
                  Slå ihop {ids.length} texter
                </button>
              ) : null;
            })()}
            {selected.length > 0 && (
              <button type="button" role="menuitem" onClick={stopSelecting}>
                Avbryt markering
              </button>
            )}
            {(() => {
              const cur = docs?.find((d) => d.id === menu.id)?.tag ?? null;
              return (
                <>
                  {folders
                    .filter(([t]) => t !== cur)
                    .map(([t]) => (
                      <button key={t} type="button" role="menuitem" onClick={() => void moveToFolder(menu.id, t)}>
                        Flytta till {t}
                      </button>
                    ))}
                  {cur && folderTags.has(cur) && (
                    <button type="button" role="menuitem" onClick={() => void moveToFolder(menu.id, null)}>
                      Ta ur mappen {cur}
                    </button>
                  )}
                </>
              );
            })()}
          </div>
        )}
        </>
        )}
        {supabase && (
          <div className="sidebar-foot">
            <button
              type="button"
              className={`trash-btn ${view === "trash" ? "on" : ""}`}
              onClick={() => (view === "trash" ? closeTrash() : openTrash())}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6" />
              </svg>
              Papperskorg
            </button>
            <button type="button" className="signout" onClick={() => void supabase?.auth.signOut()}>
              Logga ut
            </button>
          </div>
        )}
      </aside>
      <div className={`main ${showList ? "" : "open"}`}>
        {view === "trash" ? (
          trashOpenId ? (
            <TrashViewer
              key={trashOpenId}
              docId={trashOpenId}
              item={trash?.find((d) => d.id === trashOpenId)}
              onBack={() => setShowList(true)}
              onRestore={(t) => void onRestore(t)}
              onDeleteForever={(t) => void onDeleteForever(t)}
            />
          ) : (
            <div className="win">
              <header className="bar">
                <button type="button" className="back" onClick={() => setShowList(true)} aria-label="Tillbaka till papperskorgen">
                  <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M15 5l-7 7 7 7" />
                  </svg>
                </button>
              </header>
              <div className="empty-state">Välj en anteckning i papperskorgen för att läsa den</div>
            </div>
          )
        ) : (
        <Editor
          key={activeId}
          docId={activeId}
          allTags={allTags}
          onBack={() => setShowList(true)}
          onSaved={onSaved}
          onEmptied={onEmptied}
          onRenameTag={onRenameTag}
          onDelete={() => onDelete(activeId)}
          latest={latest}
          onOpenLatest={() => latest && onSelect(latest.id)}
          tagPush={tagPush?.id === activeId ? tagPush : null}
        />
        )}
      </div>
      {toast && (
        <div className="undo-toast" role="status" key={toast.key}>
          <span>Anteckningen slängd</span>
          <button type="button" onClick={() => void onUndo()}>
            Ångra
          </button>
          <span className="undo-bar" style={{ animationDuration: `${UNDO_MS}ms` }} aria-hidden="true" />
        </div>
      )}
    </div>
  );
}

/** Papperskorgen i sidofältet: slängda anteckningar, senast slängd överst. */
function TrashPanel({
  trash,
  openId,
  msg,
  onClose,
  onOpen,
  onRestore,
  onDeleteForever,
  onEmpty,
}: {
  trash: TrashedDoc[] | undefined;
  openId: string | null;
  msg: string;
  onClose: () => void;
  onOpen: (id: string) => void;
  onRestore: (t: TrashedDoc) => void;
  onDeleteForever: (t: TrashedDoc) => void;
  onEmpty: () => void;
}) {
  return (
    <>
      <div className="trash-head">
        <button type="button" className="trash-back" onClick={onClose} aria-label="Tillbaka till anteckningarna">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M15 5l-7 7 7 7" />
          </svg>
          Anteckningar
        </button>
        <h2 className="trash-title">Papperskorg</h2>
        <p className="trash-note">{msg || "Raderas automatiskt efter 30 dagar"}</p>
        {trash && trash.length > 0 && (
          <button type="button" className="trash-empty-btn" onClick={onEmpty}>
            Töm papperskorgen
          </button>
        )}
      </div>
      <div className="notes">
        {trash === undefined && <div className="notes-empty">Laddar…</div>}
        {trash?.length === 0 && <div className="notes-empty">Papperskorgen är tom</div>}
        {trash?.map((t) => (
          <div key={t.id} className={`trash-row ${t.id === openId ? "active" : ""}`}>
            <button type="button" className="note-item" onClick={() => onOpen(t.id)}>
              <span className="note-title">{t.title || "Namnlöst"}</span>
              <span className="note-meta">
                <span className="note-time">Slängd {trashedWhen(t.deleted_at)}</span>
              </span>
              <span className="note-meta">
                <span className="note-preview">{(t.content_text || "Tomt").replace(/\s+/g, " ").slice(0, 80)}</span>
              </span>
            </button>
            <div className="trash-actions">
              <button type="button" className="trash-restore" onClick={() => onRestore(t)}>
                Återställ
              </button>
              <button type="button" className="trash-delete" onClick={() => onDeleteForever(t)}>
                Radera permanent
              </button>
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

/** En slängd anteckning: går att läsa men inte redigera. */
function TrashViewer({
  docId,
  item,
  onBack,
  onRestore,
  onDeleteForever,
}: {
  docId: string;
  item?: TrashedDoc;
  onBack: () => void;
  onRestore: (t: TrashedDoc) => void;
  onDeleteForever: (t: TrashedDoc) => void;
}) {
  const [doc, setDoc] = useState<Doc | null | undefined>(undefined);
  const editor = useEditor({ extensions: [StarterKit], content: "", editable: false });

  useEffect(() => {
    loadTrashedDoc(docId)
      .then(setDoc)
      .catch(() => setDoc(null));
  }, [docId]);

  useEffect(() => {
    if (editor && doc?.mode === "rich") editor.commands.setContent(doc.content_html, { emitUpdate: false });
  }, [editor, doc]);

  return (
    <div className="win">
      <header className="bar">
        <button type="button" className="back" onClick={onBack} aria-label="Tillbaka till papperskorgen" title="Papperskorg">
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M15 5l-7 7 7 7" />
          </svg>
        </button>
        <h1 className="title title-static">{doc?.title || item?.title || "Namnlöst"}</h1>
      </header>
      <div className="save-box-wrap">
        <span className="trash-badge">
          {item ? `Slängd ${trashedWhen(item.deleted_at)} · kan inte redigeras` : "I papperskorgen · kan inte redigeras"}
        </span>
        {item && (
          <>
            <button type="button" className="save-box" onClick={() => onRestore(item)}>
              Återställ
            </button>
            <button type="button" className="save-box secondary trash-delete-big" onClick={() => onDeleteForever(item)}>
              Radera permanent
            </button>
          </>
        )}
      </div>
      <main className="page">
        {doc === undefined && <div className="loading">Laddar…</div>}
        {doc === null && <div className="loading">Anteckningen finns inte längre i papperskorgen</div>}
        <div hidden={doc?.mode !== "rich"}>
          <EditorContent editor={editor} />
        </div>
        {doc && doc.mode !== "rich" && <div className="plain plain-read">{doc.content_text}</div>}
      </main>
    </div>
  );
}

/** Dra en anteckning åt vänster för att slänga den – som att dra bort en ikon från Dockan på Mac. */
function NoteRow({
  d,
  active,
  mark,
  onSelect,
  onMenu,
  onDelete,
  onTrash,
  onMoveStart,
}: {
  d: DocSummary;
  active: boolean;
  mark: number;
  onSelect: (e: ReactMouseEvent) => void;
  onMenu: (x: number, y: number) => void;
  onMoveStart: (x: number, y: number, touch: boolean) => void;
  onDelete: () => void;
  onTrash: () => void;
}) {
  const THROW_AWAY = -90;
  const start = useRef<{ x: number; y: number } | null>(null);
  const [dx, setDx] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [gone, setGone] = useState(false);

  const lastPointer = useRef("mouse");
  const movedAway = useRef(false);
  const onPointerDown = (e: ReactPointerEvent) => {
    lastPointer.current = e.pointerType;
    movedAway.current = false;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    start.current = { x: e.clientX, y: e.clientY };
  };

  const onPointerMove = (e: ReactPointerEvent) => {
    if (!start.current) return;
    const rawX = e.clientX - start.current.x;
    const rawY = e.clientY - start.current.y;
    if (!dragging) {
      if (Math.abs(rawX) < 10 && Math.abs(rawY) < 10) return;
      if (Math.abs(rawY) > Math.abs(rawX)) {
        // Med musen: dra upp eller ner för att flytta texten till en mapp. Med fingret: låt listan scrolla.
        if (e.pointerType === "mouse") {
          movedAway.current = true;
          onMoveStart(start.current.x, start.current.y, false);
        }
        start.current = null;
        return;
      }
      setDragging(true);
      (e.target as HTMLElement).setPointerCapture(e.pointerId);
    }
    setDx(Math.min(0, rawX));
  };

  const endDrag = () => {
    if (!dragging) {
      start.current = null;
      return;
    }
    if (dx < THROW_AWAY) {
      setGone(true);
      setDx(-400);
      window.setTimeout(onDelete, 190);
    } else {
      setDx(0);
    }
    start.current = null;
    setDragging(false);
  };

  return (
    <div
      className="note-row"
      style={{
        transform: `translateX(${dx}px)`,
        opacity: gone ? 0 : 1,
        transition: dragging ? "none" : "transform .2s ease, opacity .2s ease",
      }}
    >
      <button
        type="button"
        className={`note-item ${active ? "active" : ""} ${mark ? "marked" : ""}`}
        onContextMenu={(e) => {
          e.preventDefault();
          start.current = null;
          setDx(0);
          // Mobilen: håll kvar fingret och dra till en mapp. Släpper man utan att dra visas menyn.
          if (lastPointer.current === "touch") onMoveStart(e.clientX, e.clientY, true);
          else onMenu(e.clientX, e.clientY);
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onClick={(e) => {
          if (movedAway.current) {
            movedAway.current = false;
            return;
          }
          if (!dragging && Math.abs(dx) < 4) onSelect(e);
        }}
      >
        {mark > 0 && <span className="note-mark">{mark}</span>}
        <span className="note-title">{d.title || "Namnlöst"}</span>
        <span className="note-meta">
          <span className="note-time">{timeAgo(d.updated_at)}</span>
          {d.tag && <span className="note-tag">{d.tag}</span>}
          <span className="note-preview">{(d.content_text || "Tomt").replace(/\s+/g, " ").slice(0, 60)}</span>
        </span>
      </button>
      {active && (
        <button type="button" className="note-trash" onClick={onTrash} aria-label="Släng anteckningen" title="Släng">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6" />
          </svg>
          Släng
        </button>
      )}
    </div>
  );
}

function Editor({
  docId,
  allTags,
  onBack,
  onSaved,
  onEmptied,
  onRenameTag,
  onDelete,
  latest,
  onOpenLatest,
  tagPush,
}: {
  tagPush?: { tag: string | null; n: number } | null;
  latest?: DocSummary;
  onOpenLatest: () => void;
  docId: string;
  allTags: string[];
  onBack: () => void;
  onSaved: (s: DocSummary) => void;
  onEmptied: (id: string) => void;
  onRenameTag: (from: string, to: string) => Promise<void>;
  onDelete: () => void;
}) {
  const doc = useRef<Doc>(newDoc(docId));
  const timer = useRef<number | undefined>(undefined);
  const [mode, setMode] = useState<Mode>("plain");
  const [plain, setPlain] = useState("");
  const [title, setTitle] = useState("Namnlöst");
  // Så länge man inte själv skrivit en titel följer titeln textens första rad.
  const autoTitle = useRef(true);
  const syncAutoTitle = useCallback(() => {
    if (!autoTitle.current) return;
    const t = titleFromText(doc.current.content_text);
    doc.current.title = t;
    setTitle(t);
  }, []);
  const [tag, setTag] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>(supabase ? "idle" : "offline");
  const [ready, setReady] = useState(false);
  const [fileMsg, setFileMsg] = useState("");
  const [showChars, setShowChars] = useState(() => {
    try {
      return localStorage.getItem("count") === "chars";
    } catch {
      return false;
    }
  });
  const toggleCount = () => {
    setShowChars((v) => {
      try {
        localStorage.setItem("count", v ? "words" : "chars");
      } catch {
        // spelar ingen roll om valet inte kan sparas
      }
      return !v;
    });
  };
  const [copyMsg, setCopyMsg] = useState("");
  const [pasteMsg, setPasteMsg] = useState("");
  const plainRef = useRef<HTMLTextAreaElement>(null);

  const flush = useCallback(async () => {
    if (!supabase) return;
    // Slängd anteckning: spara inget mer, den ligger i papperskorgen som den var när den slängdes.
    if (trashedIds.has(doc.current.id)) return;
    setStatus("saving");
    try {
      // Tom anteckning (ingen text) sparas inte – och tas bort om den redan fanns sparad.
      if (!doc.current.content_text.trim()) {
        await deleteEmptyDoc(doc.current.id);
        setStatus("idle");
        onEmptied(doc.current.id);
        return;
      }
      await saveDoc({ ...doc.current });
      setStatus("saved");
      onSaved({
        id: doc.current.id,
        title: doc.current.title,
        content_text: doc.current.content_text,
        mode: doc.current.mode,
        tag: doc.current.tag,
        updated_at: new Date().toISOString(),
      });
    } catch {
      setStatus("error");
    }
  }, [onSaved, onEmptied]);

  const schedule = useCallback(() => {
    if (!supabase) return;
    setStatus("dirty");
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(flush, DEBOUNCE_MS);
  }, [flush]);

  const editor = useEditor({
    extensions: [StarterKit, Placeholder.configure({ placeholder: "Skriv något…" })],
    content: "",
    editorProps: {
      handlePaste: (_view, event) => {
        const link = linkOnly(event.clipboardData?.getData("text/plain") ?? "");
        if (!link || (doc.current.content_text || "").trim()) return false;
        void pasteArticleRef.current(link);
        return true;
      },
    },
    onUpdate: ({ editor }) => {
      doc.current.content_html = editor.getHTML();
      doc.current.content_text = editor.getText({ blockSeparator: "\n" });
      syncAutoTitle();
      schedule();
    },
  });

  useEffect(() => {
    if (!editor) return;
    loadDoc(docId)
      .then((d) => {
        if (d) {
          doc.current = d;
          autoTitle.current = d.title === "Namnlöst" || d.title === titleFromText(d.content_text);
          setTitle(d.title);
          setTag(d.tag);
          setMode(d.mode);
          setPlain(d.content_text);
          editor.commands.setContent(d.content_html, { emitUpdate: false });
        }
      })
      .catch(() => setStatus("error"))
      .finally(() => setReady(true));
  }, [editor, docId]);

  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === "hidden" && timer.current) {
        window.clearTimeout(timer.current);
        timer.current = undefined;
        void flush();
      }
    };
    document.addEventListener("visibilitychange", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      if (timer.current) {
        window.clearTimeout(timer.current);
        void flush();
      }
    };
  }, [flush]);

  const toggle = (next: Mode) => {
    if (next === mode || !editor) return;
    if (next === "plain") {
      setPlain(editor.getText({ blockSeparator: "\n" }));
    } else {
      editor.commands.setContent(textToHtml(plain), { emitUpdate: false });
      doc.current.content_html = editor.getHTML();
    }
    doc.current.mode = next;
    setMode(next);
    schedule();
  };

  const onPlain = (v: string) => {
    setPlain(v);
    doc.current.content_text = v;
    doc.current.content_html = textToHtml(v);
    syncAutoTitle();
    schedule();
  };

  const onTitle = (v: string) => {
    setTitle(v);
    autoTitle.current = !v.trim();
    doc.current.title = v || "Namnlöst";
    schedule();
  };

  // Texten flyttades till en mapp i listan medan den är öppen: ta över den nya taggen.
  useEffect(() => {
    if (!tagPush) return;
    doc.current.tag = tagPush.tag;
    setTag(tagPush.tag);
  }, [tagPush]);

  const setDocTag = (next: string | null) => {
    setTag(next);
    doc.current.tag = next;
    schedule();
  };
  // Samma tagg vald igen -> taggen tas bort från anteckningen.
  const pickTag = (t: string) => setDocTag(t === tag ? null : t);
  const newTag = () => {
    const next = window.prompt("Namn på ny tagg")?.trim();
    if (next) setDocTag(next);
  };
  const renameCurrentTag = async () => {
    if (!tag) return;
    const to = window.prompt(`Nytt namn på taggen "${tag}"`, tag)?.trim();
    if (!to || to === tag) return;
    // Byt även i den öppna anteckningen, så den gamla taggen inte sparas tillbaka efteråt.
    doc.current.tag = to;
    setTag(to);
    try {
      await onRenameTag(tag, to);
    } catch {
      setStatus("error");
    }
    schedule();
  };
  const tagOptions = tag && !allTags.includes(tag) ? [...allTags, tag] : allTags;

  const exportLabel: Record<"shared" | "handle" | "download", string> = {
    shared: "Delad ✓",
    handle: "Sparad i fil ✓",
    download: "Nedladdad",
  };

  const [shareOpen, setShareOpen] = useState(false);
  const [shareMsg, setShareMsg] = useState("");
  const [gdocLink, setGdocLink] = useState("");

  // Ladda Googles inloggning i förväg när Spara-menyn öppnas, så klicket kan öppna Googles fönster direkt.
  useEffect(() => {
    if (shareOpen) loadGis().catch(() => {});
  }, [shareOpen]);

  const shareToGoogleDocs = async () => {
    setShareOpen(false);
    setGdocLink("");
    setShareMsg("Skapar dokument…");
    try {
      await loadGis();
      const title = doc.current.title || "Namnlöst";
      const html = doc.current.mode === "rich" && doc.current.content_html ? doc.current.content_html : textToHtml(doc.current.content_text);
      const link = await createGoogleDoc(title, html);
      setShareMsg("");
      // Öppna direkt om webbläsaren tillåter det, annars visas en länk.
      const w = window.open(link, "_blank", "noopener");
      if (!w) setGdocLink(link);
      else setShareMsg("Skapat i Google Docs ✓");
      window.setTimeout(() => setShareMsg((m) => (m.includes("✓") ? "" : m)), 2400);
    } catch (err) {
      const msg = (err as Error).message;
      setShareMsg(/Avbrutet|popup_closed|access_denied/.test(msg) ? "" : "Kunde inte skapa dokumentet");
      window.setTimeout(() => setShareMsg(""), 2800);
    }
  };

  // ElevenReader: telefonens delningsmeny med texten, välj ElevenReader där och lyssna.
  // Väldigt långa texter skickas som .txt-fil i stället, eftersom delningsmenyn inte klarar hur mycket text som helst.
  // Dator utan delningsmeny: texten kopieras så den kan klistras in i ElevenReader.
  const shareToElevenReader = async () => {
    setShareOpen(false);
    const title = doc.current.title || "Namnlöst";
    const text = doc.current.content_text;
    const flash = (m: string) => {
      setShareMsg(m);
      window.setTimeout(() => setShareMsg(""), 2400);
    };
    try {
      const nav = navigator as Navigator & { canShare?: (data?: ShareData) => boolean };
      const file = new File([text], `${title}.txt`, { type: "text/plain" });
      if (text.length > 50000 && nav.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title });
      } else if (navigator.share) {
        await navigator.share({ title, text: `${title}\n\n${text}` });
      } else {
        await navigator.clipboard.writeText(`${title}\n\n${text}`);
        flash("Kopierad – klistra in i ElevenReader");
      }
    } catch (err) {
      if ((err as Error).name !== "AbortError") flash("Kunde inte dela");
    }
  };

  // Gmail i webbläsaren: nytt mejl med titeln som ämne och texten i mejlet (filer kan inte bifogas via länk).
  const shareToGmail = () => {
    setShareOpen(false);
    const url = `https://mail.google.com/mail/?view=cm&fs=1&su=${encodeURIComponent(doc.current.title)}&body=${encodeURIComponent(doc.current.content_text)}`;
    window.open(url, "_blank", "noopener");
  };

  // PDF: A4, 4,5 cm marginal på båda sidor, rubrik, datum, brödtext i Times och sidnummer längst ner.
  const shareAsPdf = async () => {
    setShareOpen(false);
    try {
      const { jsPDF } = await import("jspdf");
      const pdf = new jsPDF({ unit: "mm", format: "a4" });
      const side = 45;
      const top = 32;
      const pageW = pdf.internal.pageSize.getWidth();
      const pageH = pdf.internal.pageSize.getHeight();
      const width = pageW - side * 2;
      const bottom = pageH - 30;
      let y = top;

      pdf.setFont("helvetica", "bold").setFontSize(20).setTextColor(21, 21, 21);
      for (const line of pdf.splitTextToSize(doc.current.title || "Namnlöst", width) as string[]) {
        pdf.text(line, side, y);
        y += 8.5;
      }
      y -= 2;
      pdf.setFont("helvetica", "normal").setFontSize(9).setTextColor(130, 130, 130);
      pdf.text(new Date().toLocaleDateString("sv-SE", { day: "numeric", month: "long", year: "numeric" }), side, y + 4);
      y += 9;
      pdf.setDrawColor(210, 210, 210).setLineWidth(0.2).line(side, y, pageW - side, y);
      y += 11;

      pdf.setFont("times", "normal").setFontSize(12).setTextColor(30, 30, 30);
      const lineH = 6.2;
      for (const line of pdf.splitTextToSize(doc.current.content_text, width) as string[]) {
        if (y > bottom) {
          pdf.addPage();
          y = top;
        }
        if (line.trim()) pdf.text(line, side, y);
        y += line.trim() ? lineH : lineH * 0.75;
      }

      const pages = pdf.getNumberOfPages();
      if (pages > 1) {
        pdf.setFont("helvetica", "normal").setFontSize(8.5).setTextColor(150, 150, 150);
        for (let n = 1; n <= pages; n++) {
          pdf.setPage(n);
          pdf.text(`${n} / ${pages}`, pageW / 2, pageH - 16, { align: "center" });
        }
      }
      const name = `${doc.current.title || "Namnlöst"}.pdf`;
      const file = new File([pdf.output("blob")], name, { type: "application/pdf" });
      const nav = navigator as Navigator & { canShare?: (data?: { files?: File[] }) => boolean };
      if (window.matchMedia("(pointer: coarse)").matches && nav.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: doc.current.title });
      } else {
        pdf.save(name);
      }
    } catch (err) {
      if ((err as Error).name !== "AbortError") {
        setShareMsg("Kunde inte göra PDF");
        window.setTimeout(() => setShareMsg(""), 1800);
      }
    }
  };

  const onShare = () => setShareOpen((v) => !v);

  // Spara det senast skrivna först, så det följer med till papperskorgen.
  const onTrashClick = async () => {
    if (timer.current) {
      window.clearTimeout(timer.current);
      timer.current = undefined;
      await flush();
    }
    onDelete();
  };

  useEffect(() => {
    if (!shareOpen) return;
    const close = (e: PointerEvent) => {
      if (!(e.target as HTMLElement).closest(".share")) setShareOpen(false);
    };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [shareOpen]);

  const onExportFile = async () => {
    try {
      const kind = await saveOrShareText(docId, doc.current.title, doc.current.content_text);
      setFileMsg(exportLabel[kind]);
    } catch (err) {
      if ((err as Error).name !== "AbortError") setFileMsg("Kunde inte spara filen");
    } finally {
      window.setTimeout(() => setFileMsg(""), 1800);
    }
  };

  const flashPaste = (m: string, ms = 2400) => {
    setPasteMsg(m);
    if (ms) window.setTimeout(() => setPasteMsg(""), ms);
  };

  // Läsläge: en webbadress inklistrad i en tom anteckning blir artikelns rena text, med artikelns rubrik som titel.
  const isEmptyNote = () => !(doc.current.content_text || "").trim();
  const pasteArticle = async (url: string) => {
    flashPaste("Hämtar artikel…", 0);
    try {
      const a = await fetchArticle(url);
      const body = articleBody(a);
      if (doc.current.mode === "rich") editor?.commands.setContent(textToHtml(body));
      else onPlain(body);
      onTitle(a.title);
      setDocTag(ARTICLE_TAG);
      flashPaste("Artikel hämtad, ligger i Artiklar ✓");
    } catch (err) {
      if (doc.current.mode === "rich") editor?.commands.setContent(textToHtml(url));
      else onPlain(url);
      flashPaste((err as Error).message || "Kunde inte hämta artikeln", 4000);
    }
  };
  const pasteArticleRef = useRef(pasteArticle);
  pasteArticleRef.current = pasteArticle;

  // Klistra in det som ligger i urklipp där markören står (ersätter markerad text).
  const onPaste = async () => {
    const flash = (m: string) => flashPaste(m);
    let text = "";
    try {
      text = await navigator.clipboard.readText();
    } catch {
      flash("Fick inte läsa urklipp");
      return;
    }
    if (!text) {
      flash("Urklipp är tomt");
      return;
    }
    const link = linkOnly(text);
    if (link && isEmptyNote()) {
      void pasteArticle(link);
      return;
    }
    if (mode === "rich") {
      editor?.chain().focus().insertContent(textToHtml(text)).run();
    } else {
      const ta = plainRef.current;
      const from = ta?.selectionStart ?? plain.length;
      const to = ta?.selectionEnd ?? plain.length;
      onPlain(plain.slice(0, from) + text + plain.slice(to));
      requestAnimationFrame(() => {
        if (!ta) return;
        ta.focus();
        ta.setSelectionRange(from + text.length, from + text.length);
      });
    }
    flash("Inklistrad ✓");
  };

  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(doc.current.content_text);
      setCopyMsg("Kopierad ✓");
    } catch {
      setCopyMsg("Kunde inte kopiera");
    } finally {
      window.setTimeout(() => setCopyMsg(""), 1800);
    }
  };

  const rich = mode === "rich";
  const currentText = rich ? (editor?.getText({ blockSeparator: "\n" }) ?? "") : plain;
  const wordCount = currentText.trim() ? currentText.trim().split(/\s+/).length : 0;
  // Tecken inklusive mellanslag, som i Word (radbrytningar räknas inte).
  const charCount = [...currentText.replace(/\n/g, "")].length;
  const btn = (label: string, active: boolean | undefined, run: () => void, cls = "") => (
    <button
      type="button"
      className={`tb ${cls} ${active ? "on" : ""}`}
      disabled={!rich}
      onMouseDown={(e) => e.preventDefault()}
      onClick={run}
    >
      {label}
    </button>
  );
  const c = () => editor?.chain().focus();

  return (
    <div className="win">
      <header className="bar">
        <button type="button" className="back" onClick={onBack} aria-label="Tillbaka till listan" title="Alla texter">
          <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M15 5l-7 7 7 7" />
          </svg>
        </button>
        <input
          className="title"
          value={title === "Namnlöst" ? "" : title}
          placeholder="Namnlöst"
          onChange={(e) => onTitle(e.target.value)}
          aria-label="Titel"
        />
        <div className="bar-actions">
          <button
            type="button"
            className="word-count"
            onClick={toggleCount}
            title={showChars ? "Visa antal ord" : "Visa antal tecken"}
          >
            {showChars ? `${charCount.toLocaleString("sv-SE")} tecken` : `${wordCount.toLocaleString("sv-SE")} ord`}
          </button>
        </div>
      </header>
      <div className="save-box-wrap">
        {latest && (
          <button type="button" className="save-box secondary" onClick={onOpenLatest} title={`Öppna "${latest.title || "Namnlöst"}"`}>
            Senast
          </button>
        )}
        <button type="button" className="save-box secondary" onClick={onCopy}>
          {copyMsg || "Kopiera"}
        </button>
        <button type="button" className="save-box secondary" onMouseDown={(e) => e.preventDefault()} onClick={onPaste}>
          {pasteMsg || "Klistra in"}
        </button>
        <div className="share">
          <button type="button" className="save-box" onClick={onShare} aria-expanded={shareOpen}>
            {fileMsg || shareMsg || "Spara"}
          </button>
          {shareOpen && (
            <div className="share-menu" role="menu">
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setShareOpen(false);
                  void onExportFile();
                }}
              >
                Som textfil
                <small>En .txt-fil med texten</small>
              </button>
              <button type="button" role="menuitem" onClick={shareAsPdf}>
                Som PDF
                <small>Rubrik och text på A4</small>
              </button>
              <button type="button" role="menuitem" onClick={shareToElevenReader}>
                Lyssna i ElevenReader
                <small>Välj ElevenReader i delningsmenyn</small>
              </button>
              <button type="button" role="menuitem" onClick={() => void shareToGoogleDocs()}>
                Till Google Docs
                <small>Ett nytt dokument i din Drive</small>
              </button>
              <button type="button" role="menuitem" onClick={shareToGmail}>
                Skicka med Gmail
                <small>Texten i ett nytt mejl</small>
              </button>
            </div>
          )}
        </div>
        <button type="button" className="save-box secondary" onClick={() => void onTrashClick()}>
          Släng
        </button>
        {gdocLink && (
          <a className="save-box gdoc-link" href={gdocLink} target="_blank" rel="noopener" onClick={() => setGdocLink("")}>
            Öppna i Google Docs
          </a>
        )}
      </div>
      <div className="toolbar">
        {rich && (
          <>
            {btn("B", editor?.isActive("bold"), () => c()?.toggleBold().run(), "b")}
            {btn("I", editor?.isActive("italic"), () => c()?.toggleItalic().run(), "i")}
            {btn("S", editor?.isActive("strike"), () => c()?.toggleStrike().run(), "s")}
            <span className="sep" />
            {btn("H1", editor?.isActive("heading", { level: 1 }), () => c()?.toggleHeading({ level: 1 }).run())}
            {btn("H2", editor?.isActive("heading", { level: 2 }), () => c()?.toggleHeading({ level: 2 }).run())}
            <span className="sep" />
            {btn("•", editor?.isActive("bulletList"), () => c()?.toggleBulletList().run())}
            {btn("1.", editor?.isActive("orderedList"), () => c()?.toggleOrderedList().run())}
          </>
        )}
        {rich && <span className="sep" />}
        <PickMenu className="tag-select" label={tag ?? "Ingen tagg"} on={!!tag} ariaLabel="Tagg">
          {(close) => (
            <>
              {tagOptions.map((t) => (
                <PickItem
                  key={t}
                  selected={t === tag}
                  onClick={() => {
                    pickTag(t);
                    close();
                  }}
                >
                  {t}
                </PickItem>
              ))}
              {tagOptions.length > 0 && <div className="pick-sep" />}
              <PickItem
                onClick={() => {
                  close();
                  newTag();
                }}
              >
                + Ny tagg…
              </PickItem>
              {tag && (
                <PickItem
                  onClick={() => {
                    close();
                    void renameCurrentTag();
                  }}
                >
                  Byt namn på "{tag}"…
                </PickItem>
              )}
            </>
          )}
        </PickMenu>
        <div className="seg" role="group" aria-label="Läge">
          <button className={rich ? "on" : ""} onClick={() => toggle("rich")}>Rich text</button>
          <button className={!rich ? "on" : ""} onClick={() => toggle("plain")}>Ren text</button>
        </div>
      </div>
      <main className="page">
        {!ready && <div className="loading">Laddar…</div>}
        <div hidden={!rich}>
          <EditorContent editor={editor} />
        </div>
        {!rich && (
          <textarea
            ref={plainRef}
            className="plain"
            value={plain}
            onChange={(e) => onPlain(e.target.value)}
            onPaste={(e) => {
              const link = linkOnly(e.clipboardData.getData("text/plain"));
              if (!link || plain.trim()) return;
              e.preventDefault();
              void pasteArticle(link);
            }}
            placeholder="Skriv något… eller klistra in en webbadress"
            spellCheck
            autoFocus
          />
        )}
      </main>
    </div>
  );
}
