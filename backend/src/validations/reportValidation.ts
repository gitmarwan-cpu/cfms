import { query } from "express-validator";

const isRealIsoDate = (value: unknown): value is string => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
};

const complaintReportValidation = [
  query("from")
    .optional()
    .custom(isRealIsoDate)
    .withMessage("تاريخ البداية غير صالح"),
  query("to")
    .optional()
    .custom(isRealIsoDate)
    .withMessage("تاريخ النهاية غير صالح"),
  query("to")
    .optional()
    .custom((to, { req }) => {
      const from = req.query?.from;
      if (
        typeof from === "string" &&
        typeof to === "string" &&
        isRealIsoDate(from) &&
        isRealIsoDate(to) &&
        from > to
      ) {
        throw new Error("تاريخ النهاية يجب أن يكون في يوم البداية أو بعده");
      }
      return true;
    })
    .withMessage("نطاق التواريخ غير صالح"),
  query("organizationNodeId")
    .optional()
    .isInt({ min: 1 })
    .withMessage("الوحدة التنظيمية المحددة غير صالحة"),
];

export { complaintReportValidation };
