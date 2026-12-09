// Reports advanced tools access: accountant company role, or firm access (firm staff).
import { useQuery } from "@tanstack/react-query";
import { canAccessNraCenter } from "@shared/access";
import { useDefaultCompany } from "@/hooks/useDefaultCompany";
import { useCurrentUser } from "@/hooks/useCurrentUser";
import { companyAccessQueryKey, type CompanyAccess } from "@/lib/auth";
import { canUseAdvancedReportTools } from "./model/advancedAccess";

export function useAdvancedReportsAccess(): { known: boolean; allowed: boolean } {
  const { companyId, companies } = useDefaultCompany();
  const { data: currentUser, isLoading: userLoading } = useCurrentUser();
  const { data: access, isLoading: accessLoading } = useQuery<CompanyAccess>({
    queryKey: companyAccessQueryKey(companyId),
    enabled: !!companyId,
    staleTime: 60_000,
  });
  // /api/companies adds `myRole` to each row; WorkspaceCompany does not declare it.
  const company = companies?.find((c) => c.id === companyId) as
    | ((typeof companies)[number] & { myRole?: string | null })
    | undefined;
  const known = !userLoading && (!companyId || (!accessLoading && !!access));
  const allowed = canUseAdvancedReportTools({
    companyRole: access?.role ?? company?.myRole,
    viaFirmAccess:
      access?.viaFirmAccess === true ||
      (company?.companyType === "client" &&
        company.myRole == null &&
        currentUser?.userType !== "client"),
    isFirmUser: canAccessNraCenter(currentUser),
  });
  return { known, allowed };
}
