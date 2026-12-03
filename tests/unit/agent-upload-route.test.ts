import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({ upload: vi.fn() }));
vi.mock("@/lib/agent-token", () => ({ authenticateAgent: async () => ({ user: { id: "u1" }, tokenId: "t1", agent: "Claude" }) }));
vi.mock("@/lib/api-helpers", () => ({ errorResponse: () => new Response("err", { status: 500 }), limitOr429: () => null }));
vi.mock("@/lib/agent-upload", async (orig) => ({ ...(await orig<typeof import("@/lib/agent-upload")>()), agentUpload: m.upload }));

beforeEach(() => m.upload.mockReset());

describe("POST /api/agent/upload content-length", () => {
  it("Content-Length yoksa 411 döner ve gövde okunmaz", async () => {
    const { POST } = await import("@/app/api/agent/upload/route");
    const req = new Request("http://x/api/agent/upload", { method: "POST", headers: { "content-type": "multipart/form-data; boundary=x" } });
    const spy = vi.spyOn(req, "formData");
    const res = await POST(req);
    expect(res.status).toBe(411);
    expect(spy).not.toHaveBeenCalled();
    expect(m.upload).not.toHaveBeenCalled();
  });

  it("aşırı büyük Content-Length 413 döner", async () => {
    const { POST } = await import("@/app/api/agent/upload/route");
    const req = new Request("http://x/api/agent/upload", { method: "POST", headers: { "content-length": String(10 ** 12) } });
    expect((await POST(req)).status).toBe(413);
  });
});
