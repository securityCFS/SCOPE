"use client";
import { useState } from "react";
import { Copy, PackagePlus } from "lucide-react";

const example =
  "scope plugin inspect /path/to/your-plugin\nscope plugin add /path/to/your-plugin\n# 更新已安装外部插件（保留本地配置与密钥）：\nscope plugin update /path/to/your-plugin";
export function PluginImportGuide() {
  const [message, setMessage] = useState("");
  async function copy() {
    try { await navigator.clipboard.writeText(example); setMessage("已复制示例命令"); }
    catch { setMessage("无法复制，请手动选择命令"); }
  }
  return <details className="scope-plugin-import">
    <summary><PackagePlus size={15} />导入外部插件<span>纯 ESM · 零打包</span></summary>
    <div><p>外部插件可维护在独立仓库中（基于 Node.js 22+ 原生 ESM、<code>fetch</code> 与全局 <code>WebSocket</code>，无需 npm 打包），在运行 SCOPE 的电脑上检查并导入插件目录：</p>
      <pre>{example}</pre>
      <button className="center-secondary" onClick={() => void copy()}><Copy size={13} />复制示例</button>
      <span role="status">{message}</span>
      <p>重启 SCOPE 后刷新此页即可启用；后续拉取外部插件仓库更新后运行 <code>scope plugin update &lt;目录&gt;</code> 原地升级并自动保留配置与密钥。</p>
      <p className="settings-hint">插件以服务权限运行，请先检查来源和代码。支持 Protocol v1 / v2 / v3（<code>scope-plugin.json</code> + <code>apply(ctx)</code>），支持顶栏实时面板、徽章、密钥与 SSE 推流。</p>
    </div>
  </details>;
}
