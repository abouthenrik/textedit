import { createClient } from "@supabase/supabase-js";
import type { Database } from "./database.types";

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const key = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;

export const supabase = url && key ? createClient<Database>(url, key) : null;

export type Mode = "rich" | "plain";
export interface Doc {
  id: string;
  title: string;
  content_html: string;
  content_text: string;
  mode: Mode;
  tag: string | null;
}

export interface DocSummary {
  id: string;
  title: string;
  content_text: string;
  mode: Mode;
  tag: string | null;
  updated_at: string;
}

/** En anteckning i papperskorgen: deleted_at är tiden den slängdes. */
export interface TrashedDoc extends DocSummary {
  deleted_at: string;
}

export interface Profile {
  id: string;
  email: string | null;
  approved: boolean;
  is_admin: boolean;
}

export async function fetchMyProfile(userId: string): Promise<Profile | null> {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from("profiles")
    .select("id,email,approved,is_admin")
    .eq("id", userId)
    .maybeSingle();
  if (error) throw error;
  return data as Profile | null;
}

export async function listDocs(): Promise<DocSummary[]> {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from("documents")
    .select("id,title,content_text,mode,tag,updated_at")
    .is("deleted_at", null)
    .order("updated_at", { ascending: false });
  if (error) throw error;
  return (data as DocSummary[]) ?? [];
}

export async function loadDoc(id: string): Promise<Doc | null> {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from("documents")
    .select("id,title,content_html,content_text,mode,tag")
    .eq("id", id)
    .is("deleted_at", null)
    .maybeSingle();
  if (error) throw error;
  return data as Doc | null;
}

/** Läs en anteckning som ligger i papperskorgen (för att visa den, inte redigera). */
export async function loadTrashedDoc(id: string): Promise<Doc | null> {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from("documents")
    .select("id,title,content_html,content_text,mode,tag")
    .eq("id", id)
    .not("deleted_at", "is", null)
    .maybeSingle();
  if (error) throw error;
  return data as Doc | null;
}

export async function saveDoc(doc: Doc) {
  if (!supabase) throw new Error("Supabase är inte konfigurerat");
  const { error } = await supabase
    .from("documents")
    .upsert({ ...doc, updated_at: new Date().toISOString() });
  if (error) throw error;
}

/** Byt namn på en tagg i alla anteckningar som har den. */
export async function renameTag(from: string, to: string) {
  if (!supabase) return;
  const { error } = await supabase.from("documents").update({ tag: to }).eq("tag", from).is("deleted_at", null);
  if (error) throw error;
}

/** Radera en tom anteckning direkt (den har ingen text att spara i papperskorgen). */
export async function deleteEmptyDoc(id: string) {
  if (!supabase) return;
  const { error } = await supabase.from("documents").delete().eq("id", id).is("deleted_at", null);
  if (error) throw error;
}

/** Släng: lägg anteckningen i papperskorgen. updated_at rörs inte, så den hamnar på sin gamla plats om den återställs. */
/** Lägg en anteckning i en mapp (sätt taggen), eller ta den ur mappen (null). */
export async function setDocTag(id: string, tag: string | null) {
  if (!supabase) return;
  const { error } = await supabase.from("documents").update({ tag }).eq("id", id);
  if (error) throw error;
}

export async function trashDoc(id: string) {
  if (!supabase) return;
  const { error } = await supabase.from("documents").update({ deleted_at: new Date().toISOString() }).eq("id", id);
  if (error) throw error;
}

/** Ångra / Återställ: ta tillbaka anteckningen från papperskorgen. */
export async function untrashDoc(id: string) {
  if (!supabase) return;
  const { error } = await supabase.from("documents").update({ deleted_at: null }).eq("id", id);
  if (error) throw error;
}

/** Papperskorgen, senast slängd överst. */
export async function listTrash(): Promise<TrashedDoc[]> {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from("documents")
    .select("id,title,content_text,mode,tag,updated_at,deleted_at")
    .not("deleted_at", "is", null)
    .order("deleted_at", { ascending: false });
  if (error) throw error;
  return (data as TrashedDoc[]) ?? [];
}

/** Radera permanent – bara anteckningar som redan ligger i papperskorgen. */
export async function deleteForever(id: string) {
  if (!supabase) return;
  const { error } = await supabase.from("documents").delete().eq("id", id).not("deleted_at", "is", null);
  if (error) throw error;
}

/** Töm papperskorgen (RLS gör att det bara gäller den inloggades egna anteckningar). */
export async function emptyTrash() {
  if (!supabase) return;
  const { error } = await supabase.from("documents").delete().not("deleted_at", "is", null);
  if (error) throw error;
}
