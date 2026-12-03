/**
 * Dosya/klasör adı üst sınırı. Prisma `String` alanları MySQL'de VARCHAR(191) olur (`File.name`, `Folder.name`
 * üzerinde @db.VarChar geçersiz kılması yok); 192+ karakterlik ad INSERT/UPDATE'te hata verip HTTP 500'e yol açar.
 * Tüm ad doğrulamaları bu sabiti kullanmalıdır.
 */
export const NAME_MAX_LEN = 191;
