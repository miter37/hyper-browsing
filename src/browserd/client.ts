import type { AppConfig } from "../config";
import { readToken } from "./token";
import { cliFrame, cliOwner, postRpc } from "../../scripts/rpc-transport.mjs";

export class BrowserdClient {
  constructor(private config: AppConfig) {}

  async call<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const index = process.argv.indexOf("--owner");
    const explicit = process.argv[index + 1];
    if (index >= 0 && (!explicit || explicit.startsWith("--"))) throw new Error("Missing --owner value.");
    const owner = cliOwner(index >= 0 ? explicit : undefined);
    if (method === "session.closeAll" && !owner) throw new Error("Use --owner TASK for scoped cleanup or close by session ID.");
    const frameIndex = process.argv.indexOf("--frame");
    if (frameIndex >= 0) Object.assign(params, cliFrame(method, process.argv[frameIndex + 1] ?? ""));
    const token = await readToken(this.config).catch(() => {
      throw new Error("browserd token not found. Start browserd first.");
    });
    const response = await postRpc({ endpoint: `http://${this.config.host}:${this.config.port}`, token, method, params: { owner, verbose: process.argv.includes("--verbose"), ...params } });
    return response.result as T;
  }
}
