/** 资产经营与候补联查共用税口径。客户端可直接消费此纯数据合同。 */
export const ASSET_REPORT_TAX_BASES = [
  "tax_included", "tax_excluded", "exempt", "unspecified", "mixed"
] as const;
export type AssetReportTaxBasis = typeof ASSET_REPORT_TAX_BASES[number];
