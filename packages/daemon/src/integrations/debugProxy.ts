import http from 'node:http';

export class DebugProxyServer {
  private server?: http.Server;
  private targetPort: number | null = null;

  constructor(
    private readonly proxyPort: number,
    private readonly daemonPort: number,
    private readonly token: string
  ) {}

  getStatus(): { running: boolean; proxyPort: number; targetPort: number | null } {
    return {
      running: Boolean(this.server?.listening),
      proxyPort: this.proxyPort,
      targetPort: this.targetPort,
    };
  }

  async setTarget(port: number | null): Promise<{ running: boolean; proxyPort: number; targetPort: number | null }> {
    this.targetPort = port;
    if (!port) {
      await this.stop();
      return this.getStatus();
    }
    if (!this.server) {
      await this.start();
    }
    return this.getStatus();
  }

  private buildInjectedScript(): string {
    return `<script>(function(){
if(window.__kalicodeInjected)return;window.__kalicodeInjected=true;
function report(title,content){
  try{fetch("http://127.0.0.1:${this.daemonPort}/api/feedback",{method:"POST",headers:{"Content-Type":"application/json","Authorization":"Bearer ${this.token}"},body:JSON.stringify({source:"web-console",title:title,summary:String(content).slice(0,120),content:String(content)})}).catch(function(){});}catch(e){}
}
window.addEventListener("error",function(e){report("Window Error",(e.message||"Error")+" at "+(e.filename||"")+":"+(e.lineno||0));});
window.addEventListener("unhandledrejection",function(e){report("Unhandled Rejection",String(e.reason&&e.reason.stack||e.reason||"Rejection"));});
var origErr=console.error;
console.error=function(){
  try{var args=Array.prototype.slice.call(arguments).map(function(a){return typeof a==="object"?JSON.stringify(a):String(a);}).join(" ");report("console.error",args);}catch(e){}
  return origErr.apply(console,arguments);
};
})();</script>`;
  }

  private async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      if (!this.targetPort) {
        res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('KaliCode Debug Proxy: no target port selected');
        return;
      }

      const proxyReq = http.request(
        {
          hostname: '127.0.0.1',
          port: this.targetPort,
          path: req.url,
          method: req.method,
          headers: {
            ...req.headers,
            'accept-encoding': 'identity',
          },
        },
        (proxyRes) => {
          const ct = String(proxyRes.headers['content-type'] ?? '');
          if (ct.includes('text/html')) {
            const chunks: Buffer[] = [];
            proxyRes.on('data', (c: Buffer) => chunks.push(c));
            proxyRes.on('end', () => {
              let html = Buffer.concat(chunks).toString('utf-8');
              const script = this.buildInjectedScript();
              html = html.includes('</head>') ? html.replace('</head>', script + '</head>') : script + html;
              const headers = { ...proxyRes.headers };
              delete headers['content-length'];
              delete headers['content-encoding'];
              res.writeHead(proxyRes.statusCode ?? 200, headers);
              res.end(html);
            });
          } else {
            res.writeHead(proxyRes.statusCode ?? 200, proxyRes.headers);
            proxyRes.pipe(res);
          }
        }
      );

      proxyReq.on('error', (err) => {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Proxy error: ${err.message}`);
      });

      req.pipe(proxyReq);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.proxyPort, '127.0.0.1', () => resolve());
    });
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = undefined;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}
