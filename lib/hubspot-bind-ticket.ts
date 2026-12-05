import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { PublicError } from "./security-controls";

export type BindScope = {projectId:string; languageProjectId:string|null; ticketId:string};
export interface BindingClaims extends BindScope {
  actor:string; portalId:string; connectionRevision:number; projectRevision:number; clientRevision:number;
  languageRevision:number|null; identityHash:string; remoteHash:string; modifiedAt:number; linkRevision:number|null; tombstoneOverrideReason?:string;
}
type ConfirmTicket = BindingClaims & {purpose:"hubspot.bind"; nonce:string; issuedAt:number; expiresAt:number};
const conflict = () => new PublicError("Binding confirmation expired or changed.",409,"HUBSPOT_STALE_BIND");
function signature(payload:string, key:string) {
  if (key.length < 32) throw new PublicError("Binding confirmation is unavailable.",503);
  return createHmac("sha256",key).update(payload).digest("base64url");
}
export function issueBindingTicket(claims:BindingClaims,key:string,now:number) {
  const ticket:ConfirmTicket = {...claims,purpose:"hubspot.bind",nonce:randomUUID(),issuedAt:now,expiresAt:now+300_000};
  const payload = Buffer.from(JSON.stringify(ticket)).toString("base64url");
  return {ticket,confirmationTicket:payload+"."+signature(payload,key)};
}
export function verifyBindingTicket(token:unknown,key:string,actor:string,scope:BindScope,now:number):ConfirmTicket {
  if(typeof token!=="string" || token.length>8192 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(token)) throw conflict();
  const [payload,mac]=token.split(".");
  if(!timingSafeEqual(Buffer.from(mac),Buffer.from(signature(payload,key)))) throw conflict();
  const ticket=JSON.parse(Buffer.from(payload,"base64url").toString("utf8")) as ConfirmTicket;
  if(ticket.purpose!=="hubspot.bind" || ticket.actor!==actor || ticket.projectId!==scope.projectId || ticket.languageProjectId!==scope.languageProjectId ||
    ticket.ticketId!==scope.ticketId || !Number.isSafeInteger(ticket.issuedAt) || ticket.expiresAt-ticket.issuedAt!==300_000 ||
    now < ticket.issuedAt || now >= ticket.expiresAt) throw conflict();
  return ticket;
}
