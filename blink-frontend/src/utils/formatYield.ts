export const formatYieldUsdc = (value: number): string => {
  if (!Number.isFinite(value) || value <= 0) return "0.00";
  if (value < 0.01) return value.toFixed(7);
  if (value < 1) return value.toFixed(4);
  return value.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  });
};

export const formatUsdcExact = (value: number): string => {
  if (!Number.isFinite(value)) return "0.00";
  const roundedTwo = Number(value.toFixed(2));
  if (Math.abs(value - roundedTwo) >= 0.0000001) {
    return value.toFixed(7);
  }
  return value.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
};