// Deployment bootstrap. No paid services, secrets, or arbitrary outbound fetches.
export default {
  async fetch(request) {
    const path = new URL(request.url).pathname;
    const headers = {"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"};
    const origin = request.headers.get("Origin");
    if (origin === "https://marketapro.com" || origin === "https://www.marketapro.com") {
      headers["Access-Control-Allow-Origin"] = origin;
      headers["Vary"] = "Origin";
    }
    const ok = (path === "/" || path === "/health") && (request.method === "GET" || request.method === "HEAD");
    const status = ok ? 200 : (path === "/" || path === "/health") ? 405 : 404;
    return new Response(request.method === "HEAD" ? null : JSON.stringify(ok ? {service:"marketapro-seo-api",status:"ok",stage:"bootstrap",version:"0.1.0",analysisAvailable:false} : {error:status === 405 ? "method_not_allowed" : "not_found"}), {status,headers});
  }
};
