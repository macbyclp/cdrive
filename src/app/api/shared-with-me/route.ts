import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireUser } from "@/lib/auth";
import { canAccessFolder } from "@/lib/access";
import { errorResponse } from "@/lib/api-helpers";

export async function GET() {
  try {
    const user = await requireUser();
    const [filePerms, folderPerms] = await Promise.all([
      prisma.filePermission.findMany({
        where: { userId: user.id, file: { deletedAt: null } },
        include: { file: true },
      }),
      prisma.folderPermission.findMany({
        where: { userId: user.id, folder: { deletedAt: null } },
        include: { folder: true },
      }),
    ]);
    const folders = await Promise.all(
      folderPerms.map(async (p) => ({
        ...p.folder,
        myPermission: p.permission,
        canEdit: p.permission === "EDIT" || (await canAccessFolder(user, p.folder.id, "EDIT")),
      }))
    );
    return NextResponse.json({
      files: filePerms.map((p) => ({ ...p.file, size: p.file.size.toString(), searchText: undefined, myPermission: p.permission })),
      folders,
    });
  } catch (err) {
    return errorResponse(err);
  }
}
