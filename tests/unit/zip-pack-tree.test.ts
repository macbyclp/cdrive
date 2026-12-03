import { describe, it, expect, vi, beforeEach } from "vitest";

const m = vi.hoisted(() => ({
  fileFindMany: vi.fn(),
  folderFindMany: vi.fn(),
  folderFindUnique: vi.fn(),
  canAccessFolder: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { file: { findMany: m.fileFindMany, findUnique: vi.fn() }, folder: { findMany: m.folderFindMany, findUnique: m.folderFindUnique } },
}));
vi.mock("@/lib/access", () => ({ canAccessFile: vi.fn(), canAccessFolder: m.canAccessFolder }));
vi.mock("@/lib/storage", () => ({ openReadStream: vi.fn(), statFile: vi.fn() }));

import { collectSelection, PackError, ZIP_PACK_MAX_DEPTH } from "@/lib/zip-pack";

const user = { id: "u1" } as never;
const file = (name: string) => ({ name, currentVersion: { storageKey: `k-${name}`, size: 1n } });

/** tree: id -> { name, files, children } */
function setTree(tree: Record<string, { name: string; files?: string[]; children?: string[] }>) {
  m.folderFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({ id: where.id, name: tree[where.id].name, deletedAt: null }));
  m.fileFindMany.mockImplementation(async ({ where }: { where: { folderId: string } }) => (tree[where.folderId].files ?? []).map(file));
  m.folderFindMany.mockImplementation(async ({ where }: { where: { parentId: string } }) =>
    (tree[where.parentId].children ?? []).map((id) => ({ id, name: tree[id].name })),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  m.canAccessFolder.mockResolvedValue(true);
});

describe("collectFolderTree (collectSelection üzerinden)", () => {
  it("normal ağaçta sıra ve yollar korunur (önce dosyalar, sonra alt klasörler derinlemesine)", async () => {
    setTree({
      r: { name: "Kök", files: ["a.txt"], children: ["x", "y"] },
      x: { name: "X", files: ["x1.txt"], children: ["x2"] },
      x2: { name: "X2", files: ["deep.txt"] },
      y: { name: "Y", files: ["y1.txt"] },
    });
    const { entries } = await collectSelection(user, { folderIds: ["r"] });
    expect(entries.map((e) => e.path)).toEqual(["Kök/a.txt", "Kök/X/x1.txt", "Kök/X/X2/deep.txt", "Kök/Y/y1.txt"]);
  });

  it("parentId döngüsünü 400 PackError ile reddeder", async () => {
    setTree({ r: { name: "A", children: ["b"] }, b: { name: "B", children: ["r"] } });
    const err = await collectSelection(user, { folderIds: ["r"] }).catch((e) => e);
    expect(err).toBeInstanceOf(PackError);
    expect(err.status).toBe(400);
    expect(err.message).toContain("döngü");
  });

  it("aşırı derin boş klasör zincirini 400 PackError ile reddeder", async () => {
    const tree: Record<string, { name: string; children?: string[] }> = {};
    const N = ZIP_PACK_MAX_DEPTH + 5;
    for (let i = 0; i < N; i++) tree[`f${i}`] = { name: `d${i}`, children: i + 1 < N ? [`f${i + 1}`] : [] };
    setTree(tree);
    const err = await collectSelection(user, { folderIds: ["f0"] }).catch((e) => e);
    expect(err).toBeInstanceOf(PackError);
    expect(err.status).toBe(400);
    expect(err.message).toContain("derinlik");
  });

  it("sınır derinliğindeki zincire izin verir", async () => {
    const tree: Record<string, { name: string; files?: string[]; children?: string[] }> = {};
    const N = ZIP_PACK_MAX_DEPTH + 1; // derinlik 0..64
    for (let i = 0; i < N; i++) tree[`f${i}`] = { name: `d${i}`, files: i === N - 1 ? ["z.txt"] : [], children: i + 1 < N ? [`f${i + 1}`] : [] };
    setTree(tree);
    const { entries } = await collectSelection(user, { folderIds: ["f0"] });
    expect(entries).toHaveLength(1);
  });
});
