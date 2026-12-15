export function checkDaemonHealth(options: {endpoint:string;token:string}): Promise<boolean>;

export function postRpc(options: {endpoint:string;token:string;method:string;params?:Record<string,unknown>;timeoutMs?:number;completionWaitMs?:number;requestId?:string}): Promise<{fallbackAllowed:boolean;rpcOk:boolean;result:any}>;

export function cliOwner(explicit?: string): string | undefined;

export function cliFrame(method: string, frame?: string): {frame?: string};
