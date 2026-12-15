import { setTimeout as sleep } from 'node:timers/promises';

// Cancelling a sleeping watcher should be immediate. If a visible popup is
// already being handled, the next browser action must still wait for it.
export function watchLoadPopups(poll:()=>Promise<string[]|undefined>,durationMs=8000,intervalMs=400) {
  const log:string[]=[];
  const controller=new AbortController();
  const {signal}=controller;
  const until=Date.now()+durationMs;
  const running=(async()=>{
    while (!signal.aborted && Date.now()<until) {
      try { await sleep(intervalMs,undefined,{signal}); }
      catch (error) { if (signal.aborted) return; throw error; }
      if (signal.aborted || Date.now()>=until) return;
      const actions=await poll();
      if (!actions) return;
      log.push(...actions);
    }
  })();
  return {log,stop:()=>{controller.abort();return running;}};
}
