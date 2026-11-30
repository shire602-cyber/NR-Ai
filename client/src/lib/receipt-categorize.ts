import { apiUrl } from "./api";
import { getAuthHeaders } from "./auth";
import { withCsrfHeader } from "./csrf";

export interface ReceiptCategorizeInput {
  companyId: string;
  description: string;
  amount: number | string | undefined;
  currency: string;
}

/** Ask the AI categorizer for an account name; null when it fails or has no suggestion. */
export async function categorizeReceiptWithAI(
  input: ReceiptCategorizeInput
): Promise<string | null> {
  try {
    const response = await fetch(apiUrl("/api/ai/categorize"), {
      method: "POST",
      headers: await withCsrfHeader("POST", {
        "Content-Type": "application/json",
        ...getAuthHeaders(),
      }),
      body: JSON.stringify(input),
    });
    if (response.ok) {
      const result = await response.json();
      return result.suggestedAccountName || result.category;
    }
  } catch (error) {
    console.error("AI categorization failed:", error);
  }
  return null;
}
