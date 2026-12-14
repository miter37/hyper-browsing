import type { Page } from "playwright";
import type { SiteDefinition, VerifyDefinition } from "../schema/site";
import type { VerificationOutcome } from "../runtime/metrics";
import { detectState } from "./state";
import { evaluateCondition } from "./conditions";
import { z } from 'zod';
import { LocatorStrategySchema } from '../schema/site';
import { resolveUnique } from './locators';
import { referencesFor, targetFor, type ActionTarget } from '../runtime/references';
import { captureSnapshot } from '../runtime/snapshot';
import { redactText } from '../utils/strings';

export interface VerificationResult {
  outcome: VerificationOutcome;
  details: Array<{ condition: unknown; ok?: boolean; error?: string }>;
}

export async function verifyAction(page: Page, site: SiteDefinition, verify: VerifyDefinition[], vars: Record<string, unknown>): Promise<VerificationResult> {
  if (!verify.length) return { outcome: "UNKNOWN", details: [] };
  const details: VerificationResult["details"] = [];
  let unknown = false;
  for (const condition of verify as any[]) {
    try {
      let ok: boolean;
      if (condition.type === "state_is") ok = (await detectState(page, site)).state === condition.state;
      else ok = await evaluateCondition(page, site, condition as any, vars);
      details.push({ condition, ok });
    } catch (error: any) {
      unknown = true;
      details.push({ condition, error: error?.message || String(error) });
    }
  }
  return { outcome: details.some(d=>d.ok===false) ? 'NOT_APPLIED' : unknown ? "UNKNOWN" : "APPLIED", details };
}

const TargetSchema=z.object({locator:LocatorStrategySchema.optional(),ref:z.string().regex(/^@?e\d+$/).optional(),nth:z.number().int().nonnegative().optional(),within:z.string().optional()}).strict()
 .refine(v=>Boolean(v.locator)!==Boolean(v.ref),'Use one locator or ref').refine(v=>!v.ref||(v.nth===undefined&&!v.within),'References cannot be scoped');
const FieldCheck=z.object({type:z.literal('element'),target:TargetSchema,read:z.enum(['text','value','attribute','checked','selected']),attribute:z.string().optional(),op:z.enum(['equals','contains','exists']),expected:z.union([z.string(),z.boolean()]).optional()}).strict()
 .refine(c=>c.read!=='attribute'||Boolean(c.attribute),'Attribute name required')
 .refine(c=>c.op==='exists'||c.expected!==undefined,'Expected value required')
 .refine(c=>c.op==='exists'||(c.read==='checked'||c.read==='selected'?typeof c.expected==='boolean':typeof c.expected==='string'),'Expected value type must match the read')
 .refine(c=>c.op!=='contains'||typeof c.expected==='string','Contains requires text');
// Money inputs are integer minor units (won, yen, cents). Require one explicitly
// denominated total, never pick the first number from a block of fares.
const TotalCheck = z.object({
  type: z.literal("total"),
  target: TargetSchema,
  currency: z.enum(["KRW", "JPY", "USD", "EUR", "GBP"]),
  parts: z.array(z.object({
    minor: z.number().int().min(-1e10).max(1e10),
    quantity: z.number().int().min(1).max(1000).default(1),
  }).strict()).min(1).max(100),
}).strict().transform(check => ({
  ...check, op: "equals" as const, read: "text" as const,
  expected: check.parts.reduce((sum, part) => sum + part.minor * part.quantity, 0),
}));

function readMinor(value: unknown, currency: z.infer<typeof TotalCheck>["currency"]) {
  if (typeof value !== "string") return undefined;
  const text = value.trim().replace(/\s+/g, " ").replace(/^(?:총액|총 합계|합계|결제 금액|총 결제 금액|grand total|total)\s*:?\s*/i, "");
  const match = /^(?:(KRW|JPY|USD|EUR|GBP|₩|€|£)\s*)?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?(?:\s*(KRW|JPY|USD|EUR|GBP|원|円|€|£))?$/.exec(text);
  if (!match || Boolean(match[1]) === Boolean(match[4])) return undefined;
  const unit = match[1] || match[4];
  const units: Record<string, string> = { "₩":"KRW", "원":"KRW", "円":"JPY", "€":"EUR", "£":"GBP" };
  if ((units[unit] || unit) !== currency) return undefined;
  const decimals = currency !== "KRW" && currency !== "JPY";
  if (!decimals && match[3]) return undefined;
  const minor = Number(match[2].replace(/,/g, "") + (decimals ? (match[3] || "").padEnd(2, "0") : ""));
  return Number.isSafeInteger(minor) ? minor : undefined;
}

export const PageVerificationSchema = z.object({
  checks: z.array(z.union([
    z.object({ type: z.literal("url_param"), name: z.string().min(1), expected: z.string() }).strict(),
    FieldCheck, TotalCheck,
  ])).max(20),
  waitMs: z.number().int().min(100).max(15000).optional(),
  stableMs: z.number().int().min(0).max(5000).optional(),
}).strict().refine(v => !v.stableMs || (v.waitMs !== undefined && v.stableMs < v.waitMs),
  "stableMs requires a larger waitMs");

/** Explicit, ephemeral, read-only assertions. No learning or asset persistence. */
export async function verifyPage(page:Page,input:unknown):Promise<Record<string,any>> {
 // "true"/"false" for a checked or selected read is what a caller means; accept it rather than reject the whole check.
 const checks=(input as any)?.checks;
 if(Array.isArray(checks))input={...(input as any),checks:checks.map((c:any)=>c&&c.type==='element'&&(c.read==='checked'||c.read==='selected')&&(c.expected==='true'||c.expected==='false')?{...c,expected:c.expected==='true'}:c)};
 const parsed=PageVerificationSchema.safeParse(input);
 if(!parsed.success)return {ok:false,execution:'not_started',reason:'invalid_verification',outcome:'UNKNOWN',error:parsed.error.issues.map(i=>(i.path.length?i.path.join('.')+': ':'')+i.message).join('; '),hint:'Each check is {type:"url_param",name:"q",expected:"text"} or {type:"element",target:{locator:{role:"button",name:"Save"}} or {ref:"e27"},read:"text|value|attribute|checked|selected",op:"equals|contains|exists",expected}. expected is a boolean for checked/selected, a string otherwise, and omitted for exists.',details:[]};
 return verifyUntil(page, parsed.data);
}

type VerificationSpec = z.infer<typeof PageVerificationSchema>;
type Verdict = Record<string, any>;

// Only re-read assertions. Never replay the action that led here, even after a timeout.
async function verifyUntil(page: Page, { checks, waitMs, stableMs = 0 }: VerificationSpec): Promise<Verdict> {
  const start = Date.now();
  const budget = waitMs ?? 5000;
  const deadline = start + budget;
  let attempts = 0;
  let matchedSince: number | undefined;
  let last: Verdict | undefined;
  let revision = 0;
  const changed = (frame: ReturnType<Page["mainFrame"]>) => {
    if (frame === page.mainFrame()) { revision++; matchedSince = undefined; }
  };
  const report = (verdict: Verdict) => waitMs === undefined ? verdict : {
    ...verdict, attempts, elapsedMs: Date.now() - start,
  };
  const expired = () => report({
    ok: false, execution: "completed", outcome: "UNKNOWN",
    reason: waitMs === undefined ? "verification_budget" : "verification_timeout",
    details: last?.details ?? [], pageState: last?.pageState,
  });
  if (waitMs !== undefined) page.on("framenavigated", changed);
  try {
    while (Date.now() < deadline) {
      const before = revision;
      attempts++;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          verifyPageChecks(page, checks, deadline),
          new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), Math.max(1, deadline - Date.now())); }),
        ]);
        if (!result || Date.now() >= deadline) return expired();
        last = result;
      } finally {
        clearTimeout(timer);
      }
      if (waitMs === undefined || !checks.length || page.isClosed() ||
          last.pageState?.state === "blocked" || last.details.some((d: any) => d.error === "stale_ref")) {
        return report(last);
      }
      const now = Date.now();
      if (last.ok && revision === before) {
        matchedSince ??= now;
        if (now - matchedSince >= stableMs) return report(last);
      } else {
        matchedSince = undefined;
      }
      const interval = matchedSince === undefined ? Math.min(400, attempts * 100) : Math.min(150, stableMs - (now - matchedSince));
      await new Promise(resolve => setTimeout(resolve, Math.max(1, Math.min(interval, deadline - now))));
    }
    return expired();
  } finally {
    if (waitMs !== undefined) page.off("framenavigated", changed);
  }
}
async function verifyPageChecks(page:Page,checks:z.infer<typeof PageVerificationSchema>['checks'],deadline:number):Promise<Record<string,any>> {
 const snap=await captureSnapshot(page,{limit:1,waitMs:0});
 const pageState=snap.pageState;
 if(!checks.length||pageState?.state!=='ready')return {ok:false,execution:'completed',outcome:'UNKNOWN',pageState,details:checks.map((c,index)=>({index,type:c.type,error:'page_not_ready'}))};
 const document=await page.evaluateHandle(()=>globalThis.document.documentElement).catch(()=>null);
 const url=page.mainFrame().url();const details:Record<string,any>[]=[];
 try {
 for(const [index,c]of checks.entries()){
  if(Date.now()>=deadline){details.push({index,error:'verification_budget'});continue;}
  let handle:any;
  try {
   let actual:unknown,secret=false;
   if(c.type==='url_param'){
    const values=new URL(url).searchParams.getAll(c.name);
    if(values.length>1){details.push({index,type:c.type,error:'ambiguous_url_param'});continue;}
    actual=values.length?values[0]:null;
   }else{
    let target:ActionTarget;
    const resolved=c.target.ref?await referencesFor(page).resolve(c.target.ref):await resolveUnique(page,c.target.locator!,c.target.nth,Math.min(1000,Math.max(1,deadline-Date.now())),c.target.within||c.target.locator?.within);
    if(!('locator' in resolved)){
     if(c.type!=='total'&&!c.target.ref&&'suggestions' in resolved){details.push({index,type:c.type,actual:null,expected:c.op==='exists'?true:c.expected,ok:false});continue;}
     details.push({index,type:c.type,error:'reason' in resolved?resolved.reason:'ambiguous_or_hidden'});continue;
    }
    target=resolved.locator;
    if(typeof (target as any).elementHandle==='function'){handle=await (target as any).elementHandle({timeout:Math.min(1000,Math.max(1,deadline-Date.now()))});if(!handle)throw Error('detached');target=targetFor(handle);}
    const read=await target.evaluate((el,args)=>{
      const control=(el.tagName==='LABEL'?(el as HTMLLabelElement).control:el)||el;
      const e=control as HTMLInputElement;
      const secret=e.type==='password'||/^cc-|one-time-code/.test(control.getAttribute('autocomplete')||'');
      let value:unknown;
      if(args.op==='exists')value=true;
      else if(args.read==='checked')value=e.type==='checkbox'||e.type==='radio'?(e.indeterminate?undefined:e.checked):['true','false'].includes(control.getAttribute('aria-checked')||'')?control.getAttribute('aria-checked')==='true':undefined;
      else if(args.read==='selected')value=control.tagName==='OPTION'?(control as HTMLOptionElement).selected:['true','false'].includes(control.getAttribute('aria-selected')||'')?control.getAttribute('aria-selected')==='true':undefined;
      else if(args.read==='value')value=e.value;
      else if(args.read==='attribute')value=control.getAttribute(args.attribute!);
      else value=(el as HTMLElement).innerText;
      return {value,secret};
    },c);
    actual=read.value;secret=read.secret;
   }
   if (c.type === "total") {
     const minor = secret ? undefined : readMinor(actual, c.currency);
     details.push(minor === undefined
       ? { index, type: c.type, error: "unreadable_total" }
       : { index, type: c.type, currency: c.currency, expectedMinor: c.expected, actualMinor: minor, ok: minor === c.expected });
     continue;
   }
   const expected=c.type==='element'&&c.op==='exists'?true:c.expected;
   const normalize=(v:unknown)=>typeof v==='string'?v.replace(/\s+/g,' ').trim():v;
   const ok=c.type==='element'&&c.op==='contains'?typeof actual==='string'&&String(normalize(actual)).includes(String(normalize(expected))):normalize(actual)===normalize(expected);
   if(actual===undefined){details.push({index,type:c.type,error:'unreadable_field'});continue;}
   const display=(v:unknown)=>secret?'[HIDDEN]':typeof v==='string'?redactText(v).slice(0,400):v;
   details.push({index,type:c.type,expected:display(expected),actual:display(actual),ok});
  }catch{details.push({index,type:c.type,error:'read_failed'});}
  finally{if(handle)await handle.dispose().catch(()=>{});}
 }
 const sameDocument=document&&await document.evaluate(el=>el.isConnected).catch(()=>false)&&page.mainFrame().url()===url;
 if(!sameDocument)return {ok:false,execution:'completed',outcome:'UNKNOWN',reason:'document_changed',details,pageState};
 const outcome=details.some(d=>d.ok===false)?'NOT_APPLIED':details.some(d=>d.error)?'UNKNOWN':'APPLIED';
 return {ok:outcome==='APPLIED',execution:'completed',outcome,details,pageState};
 }finally{if(document)await document.dispose().catch(()=>{});}
}
