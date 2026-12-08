// GET /api/firm/einvoicing/appointments: e-invoicing appointment status of the firm's clients.
// Read-only. Scope is the same as the client portfolio (getAccessibleCompanyIds): firm owners
// see every firm client, other staff the clients they are assigned to.
import type { Request, Response } from "express";
import { getAccessibleCompanyIds } from "../../middleware/rbac";
import { listEInvoiceAppointments } from "../../services/firm/einvoice-appointments.service";

export const handleGetFirmEInvoiceAppointments = async (req: Request, res: Response) => {
  const { id: userId, firmRole } = req.user!;
  const accessibleIds = await getAccessibleCompanyIds(
    userId,
    firmRole ?? "",
    req.user?.isAdmin === true
  );
  res.setHeader("Cache-Control", "no-store");
  res.json(await listEInvoiceAppointments(accessibleIds));
};
