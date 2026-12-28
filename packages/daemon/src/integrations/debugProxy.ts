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
    if (!port) {
      this.targetPort = null;
      await this.stop();
      return this.getStatus();
    }
    const prev = this.targetPort;
    this.targetPort = port;
    if (!this.server) {
      try {
        await this.start();
      } catch (err) {
        this.targetPort = prev;
        throw err;
      }
    }
    return this.getStatus();
  }

  private buildInjectedScript(): string {
    return `<script>(function(){
if(window.__kalicodeInjected)return;window.__kalicodeInjected=true;
function report(title,content){
  try{fetch("/__kalicode_feedback",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({source:"web-console",title:title,summary:String(content).slice(0,120),content:String(content)})}).catch(function(){});}catch(e){}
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

  private handleFeedback(req: http.IncomingMessage, res: http.ServerResponse): void {
    const chunks: Buffer[] = [];
    let size = 0;
    let aborted = false;
    req.on('data', (c: Buffer) => {
      if (aborted) return;
      size += c.length;
      if (size > 128 * 1024) {
        aborted = true;
        res.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Payload too large');
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('error', () => {
      if (!aborted) {
        aborted = true;
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bad request');
      }
    });
    req.on('end', () => {
      if (aborted) return;
      const body = Buffer.concat(chunks);
      const proxyReq = http.request(
        {
          hostname: '127.0.0.1',
          port: this.daemonPort,
          path: '/api/feedback',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': String(body.length),
            Authorization: `Bearer ${this.token}`,
          },
        },
        (proxyRes) => {
          proxyRes.on('error', () => {
            if (!res.headersSent) res.writeHead(502);
            res.end();
          });
          if (!res.headersSent) {
            res.writeHead(proxyRes.statusCode ?? 200, {
              'Content-Type': 'application/json; charset=utf-8',
            });
          }
          proxyRes.pipe(res);
        }
      );
      proxyReq.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        }
        res.end('Feedback bridge error');
      });
      proxyReq.end(body);
    });
  }

  private async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/__kalicode_feedback') {
        this.handleFeedback(req, res);
        return;
      }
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
          proxyRes.on('error', () => {
            if (!res.headersSent) res.writeHead(502);
            res.end();
          });
          const ct = String(proxyRes.headers['content-type'] ?? '');
          if (ct.includes('text/html')) {
            const chunks: Buffer[] = [];
            let htmlBytes = 0;
            const maxHtmlBytes = 2 * 1024 * 1024;
            let overflow = false;
            proxyRes.on('data', (c: Buffer) => {
              if (overflow) return;
              htmlBytes += c.length;
              if (htmlBytes > maxHtmlBytes) {
                overflow = true;
                if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
                res.end('HTML response too large for debug proxy');
                proxyRes.destroy();
                return;
              }
              chunks.push(c);
            });
            proxyRes.on('end', () => {
              if (overflow) return;
              let html = Buffer.concat(chunks).toString('utf-8');
              const script = this.buildInjectedScript();
              html = /<\/head>/i.test(html) ? html.replace(/<\/head>/i, () => script + '</head>') : script + html;
              const headers = { ...proxyRes.headers };
              delete headers['content-length'];
              delete headers['content-encoding'];
              if (!res.headersSent) res.writeHead(proxyRes.statusCode ?? 200, headers);
              res.end(html);
            });
          } else {
            if (!res.headersSent) res.writeHead(proxyRes.statusCode ?? 200, proxyRes.headers);
            proxyRes.pipe(res);
          }
        }
      );

      proxyReq.on('error', (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        }
        res.end(`Proxy error: ${err.message}`);
      });

      req.on('close', () => {
        if (!res.writableEnded) proxyReq.destroy();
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
