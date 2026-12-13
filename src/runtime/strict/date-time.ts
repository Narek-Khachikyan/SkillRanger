const dateTimePattern = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:[Zz]|[+-](\d{2}):(\d{2}))$/;
const leapYear = (y: number) => y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
const daysInMonth = (y: number, m: number) => [31, leapYear(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];

export const isRfc3339DateTime = (input: unknown): input is string => {
  if (typeof input !== "string") return false;
  const m = dateTimePattern.exec(input);
  if (!m) return false;
  const [, y, mo, d, h, mi, s, oh, om] = m;
  const year = Number(y), month = Number(mo), day = Number(d);
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month)
    && Number(h) <= 23 && Number(mi) <= 59 && Number(s) <= 59
    && (oh === undefined || (Number(oh) <= 23 && Number(om) <= 59));
};
