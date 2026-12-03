import { NAME_MAX_LEN } from "@/lib/name-limits";
import { prisma } from "@/lib/prisma";
import { formatBytes } from "@/lib/access";

class PolicyError extends Error {
  status = 400;
}

/** Admin panelinden ayarlanan dosya türü/boyutu politikalarını kontrol eder; ihlalde fırlatır. */
export async function assertFilePolicy(fileName: string, size: bigint) {
  // Tüm dosya yazma yolları buradan geçer: VARCHAR(191) aşımı DB hatası (500) yerine 400 olsun.
  if (fileName.length > NAME_MAX_LEN) throw new PolicyError(`Dosya adı en çok ${NAME_MAX_LEN} karakter olabilir.`);
  const settings = await prisma.systemSettings.findUnique({ where: { id: 1 } });
  if (!settings) return;

  if (settings.maxFileSizeBytes && size > settings.maxFileSizeBytes) {
    throw new PolicyError(
      `Dosya boyutu sınırı aşıldı: ${formatBytes(size)} > izin verilen ${formatBytes(settings.maxFileSizeBytes)}.`
    );
  }

  if (settings.blockedExtensions) {
    const blocked = settings.blockedExtensions
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean);
    const ext = fileName.includes(".") ? `.${fileName.split(".").pop()!.toLowerCase()}` : "";
    if (ext && blocked.includes(ext)) {
      throw new PolicyError(`"${ext}" uzantılı dosyalar yönetici tarafından engellendi.`);
    }
  }
}
