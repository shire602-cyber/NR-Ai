/** Upload one file to the Document Vault and return the stored reference. */
import { apiUrl } from "./api";
import { assertOnlineForWrite } from "./queryClient";
import { vaultHeaders } from "./vaultFile";
import { failedResponseMessage } from "./validation-messages";

export interface VaultUploadResult {
  id: string;
  /** The authenticated download route (`/api/documents/<id>/download`), set by the server. */
  fileUrl: string;
  fileName: string;
}

/**
 * Real multipart upload through `POST /api/companies/:id/documents`: the server checks the bytes
 * and stores the file. Callers keep the returned `fileUrl`, never a client-built path.
 */
export async function uploadVaultDocument(input: {
  companyId: string;
  file: File;
  name?: string;
  category?: string;
  fallbackError: string;
}): Promise<VaultUploadResult> {
  assertOnlineForWrite();
  const form = new FormData();
  form.append("name", input.name || input.file.name);
  form.append("category", input.category || "other");
  form.append("file", input.file, input.file.name);
  const res = await fetch(apiUrl(`/api/companies/${input.companyId}/documents`), {
    method: "POST",
    headers: await vaultHeaders("POST"),
    body: form,
    credentials: "include",
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      await failedResponseMessage(res.status, body, body.message || input.fallbackError)
    );
  }
  if (typeof body.fileUrl !== "string" || typeof body.id !== "string") {
    throw new Error(input.fallbackError);
  }
  return { id: body.id, fileUrl: body.fileUrl, fileName: body.fileName ?? input.file.name };
}
