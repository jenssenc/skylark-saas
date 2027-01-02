import { BadRequestException } from "@nestjs/common";

/** 空值不是零；设备计量表更换/归零需单独举证处理，不能伪造成负用量。 */
export function optionalUsageReading(value: unknown, label: string): number | undefined {
  if (value === undefined || value === null || (typeof value === "string" && !value.trim())) return undefined;
  if (typeof value !== "number" && typeof value !== "string") throw new BadRequestException(`${label}必须是非负数字`);
  const reading = Number(value);
  if (!Number.isFinite(reading) || reading < 0) throw new BadRequestException(`${label}必须是有限的非负数字`);
  return reading;
}

export function usageDelta(current: number, baseline?: number): number | undefined {
  if (!Number.isFinite(current) || current < 0 || (baseline !== undefined && (!Number.isFinite(baseline) || baseline < 0))) {
    throw new BadRequestException("使用量读数必须是有限的非负数字");
  }
  if (baseline === undefined) return undefined;
  if (current < baseline) throw new BadRequestException("归还读数不能小于领取基线；计量表更换或归零须另行核对证据，不能按负用量结算");
  // 使用原读数的十进制位数。不同计量表的刻度不同，不能统一舍入到金额的小数位。
  const end = decimalReading(current), start = decimalReading(baseline);
  const scale = Math.max(end.scale, start.scale);
  const atScale = (part: ReturnType<typeof decimalReading>) => part.digits * 10n ** BigInt(scale - part.scale);
  return Number(`${atScale(end) - atScale(start)}e${-scale}`);
}

function decimalReading(value: number) {
  const [digits, exponent = "0"] = String(value).split("e");
  const [integer, fraction = ""] = digits.split(".");
  return { digits: BigInt(integer + fraction), scale: fraction.length - Number(exponent) };
}

/** 旧检查保存的是两份原读数直接相减的结果。仅接受可严格复现的旧值和十进制差，缺值不推算。 */
export function verifiedUsageDelta(current: number, baseline?: number, recorded?: number): number | undefined {
  if (baseline === undefined || recorded === undefined || !Number.isFinite(current) || !Number.isFinite(baseline)
    || baseline < 0 || current < baseline) return;
  const delta = usageDelta(current, baseline);
  return recorded === delta || recorded === current - baseline ? delta : undefined;
}
