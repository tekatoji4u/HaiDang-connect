// Tiện ích dùng chung cho các Edge Function của Hải Đăng
import { createClient } from "npm:@supabase/supabase-js@2";

export const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
export const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });
export const DOMAIN = "haidang-chat.app";
export const admin = () => createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

const b64e = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b)));
const b64d = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// Băm chậm (PBKDF2) để lưu mã xác minh câu trả lời / mã OTP
export async function slowHash(v: string, saltB64?: string) {
  const salt = saltB64 ? b64d(saltB64) : crypto.getRandomValues(new Uint8Array(16));
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(v), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" }, k, 256);
  return `${b64e(salt)}$${b64e(bits)}`;
}
export async function checkHash(v: string, stored: string | null) {
  if (!stored) return false;
  const a = await slowHash(v, stored.split("$")[0]);
  if (a.length !== stored.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ stored.charCodeAt(i);
  return d === 0;
}
export const isB64 = (s: unknown, max = 4096) => typeof s === "string" && s.length > 0 && s.length <= max && /^[A-Za-z0-9+/=]+$/.test(s);
export const isHex64 = (s: unknown) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
export const isUser = (s: unknown) => typeof s === "string" && /^[a-z0-9_.]{3,20}$/.test(s);
export const isEmail = (s: unknown) => typeof s === "string" && s.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);
