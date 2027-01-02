/**
 * Rental 数据发行的合同与迁移原文核对，供宿主形成数据计划和原 Prisma 账映射。
 * 迁移字节由受控包读取，物理结构与执行收据由宿主沿原数据观察接点核验。
 */
import { createHash } from "node:crypto";
import { CoreDataContractSchema, type CoreDataContract } from "@rental-os/core-contracts";
import { corePrismaMigrationName } from "@rental-os/core-contracts/deployment";

export const RENTAL_DATA_VERSION = "0.2.0";
// PostgreSQL 17 洁净基线版本，由物理结构与完整迁移收据核定。
export const RENTAL_DATA_READABLE = { minInclusive: "0.2.0", maxExclusive: "0.3.0" } as const;
/** 与本版数据计划一起发行；宿主从同一固定包取模型，不回读作者工作区。 */
export const RENTAL_PRISMA_SCHEMA = {
  file: "prisma/schema.prisma",
  sha256: "57464543ab0121bb0ab6b2c508afec4566728c70e260e73ab4839cc51f232e18"
} as const;
export const RENTAL_DATA_MIGRATIONS = [{
  id: "rental.20261219000000-pg-initial",
  file: "prisma/migrations/20261219000000_pg_rental_initial/migration.sql",
  name: "20261219000000_pg_rental_initial",
  sha256: "ba367a7a49c15b151b0a771a06f51b88f7be0b61b6776370a207b84dee79283d"
}, {
  id: "rental.20261229010000-asset-accounting",
  file: "prisma/migrations/20261229010000_rental_asset_accounting/migration.sql",
  name: "20261229010000_rental_asset_accounting",
  sha256: "e34b8fa59b0c32de93eab608a9ba038e52b646b16bd43390ba85cd00b21d187b"
}, {
  id: "rental.20261229020000-waitlist",
  file: "prisma/migrations/20261229020000_rental_waitlist/migration.sql",
  name: "20261229020000_rental_waitlist",
  sha256: "58be0ffdf98b59e592a154e7627ca98afbf74a19ef98c84811d5e171864a08e0"
}, {
  id: "rental.20261229040000-asset-exit",
  file: "prisma/migrations/20261229040000_rental_asset_exit/migration.sql",
  name: "20261229040000_rental_asset_exit",
  sha256: "a171af0a11828e5a8e9b82a2b7a36238fcd76c4f3126851ec0448727180b6fd4"
}, {
  id: "rental.20261229050000-operating-utc",
  file: "prisma/migrations/20261229050000_rental_operating_utc/migration.sql",
  name: "20261229050000_rental_operating_utc",
  sha256: "4fd21d5f15378c3f27c116e9e343ddebf26fbbd6dcf1f2acd9a411285d01ddd6"
}, {
  id: "rental.20261229060000-purchase-returns",
  file: "prisma/migrations/20261229060000_rental_purchase_returns/migration.sql",
  name: "20261229060000_rental_purchase_returns",
  sha256: "4bf27e81b428ec4b4daf6613d78dcf8474930bdf1473cf45b5f91a970e30a9c7"
}, {
  id: "rental.20261230030000-recurring",
  file: "prisma/migrations/20261230030000_rental_recurring/migration.sql",
  name: "20261230030000_rental_recurring",
  sha256: "1cbfc649aa648abb76dbbb3082e5751dc2622cb08543c66a0a3978ee410886c1"
}, {
  id: "rental.20261230031000-preventive",
  file: "prisma/migrations/20261230031000_rental_preventive/migration.sql",
  name: "20261230031000_rental_preventive",
  sha256: "2121fa2b633b2b0836d02248c36ebe990e162bf5ee5ac13aaa8028df62170336"
}, {
  id: "rental.20261230040000-partner-assets",
  file: "prisma/migrations/20261230040000_rental_partner_assets/migration.sql",
  name: "20261230040000_rental_partner_assets",
  sha256: "7caaccfb3120fded62b0c839866629ff34a8ea88f84019f2b24d2dcb867379ff"
}, {
  id: "rental.20261230050000-transport",
  file: "prisma/migrations/20261230050000_rental_transport/migration.sql",
  name: "20261230050000_rental_transport",
  sha256: "757de1328de1085c479174b6672f9aa413a9ddfdb6abeac89b9370914bfbd3ff"
}, {
  id: "rental.20261231010000-preventive-materials",
  file: "prisma/migrations/20261231010000_rental_preventive_materials/migration.sql",
  name: "20261231010000_rental_preventive_materials",
  sha256: "f6de0de8e521aa4b6ddd10129275a46af6b1e109a4897847b582b66784cc10bd"
}, {
  id: "rental.20261231020000-asset-reentry",
  file: "prisma/migrations/20261231020000_rental_asset_reentry/migration.sql",
  name: "20261231020000_rental_asset_reentry",
  sha256: "c2abae781d6325fbdaaedae0258cc60b918057cf27887c0a9937ac7aff0ebc9c"
}, {
  id: "rental.20261231030000-inspection-claims",
  file: "prisma/migrations/20261231030000_rental_inspection_claims/migration.sql",
  name: "20261231030000_rental_inspection_claims",
  sha256: "a02e8df5880af56f8a038df401a9cfaceb320746c4a48c89d18682b616b3321c"
}, {
  id: "rental.20261231050000-forecast",
  file: "prisma/migrations/20261231050000_rental_forecast/migration.sql",
  name: "20261231050000_rental_forecast",
  sha256: "623b4c4c3a27b03d92cd52d2de461b2cafdeef96e1469a64988b3704f475e76e"
}, {
  id: "rental.20261231060000-forecast-advice",
  file: "prisma/migrations/20261231060000_rental_forecast_advice/migration.sql",
  name: "20261231060000_rental_forecast_advice",
  sha256: "384eeda3e2f96485e79eb16aaed93f476f27460ebd1f3412b48dae7d8f7d568f"
}, {
  id: "rental.20261231070000-insurance",
  file: "prisma/migrations/20261231070000_rental_insurance/migration.sql",
  name: "20261231070000_rental_insurance",
  sha256: "497c03580f7710fd5bb274118d9b8b4bf6384b0609aae437a34596198d00164c"
}, {
  id: "rental.20261231080000-insurance-claims",
  file: "prisma/migrations/20261231080000_rental_insurance_claims/migration.sql",
  name: "20261231080000_rental_insurance_claims",
  sha256: "cfc411d5a682f115c74a39f2fe9c8f3fcee777895c7d8b01896d1d97a2b456b4"
}, {
  id: "rental.20261231090000-transport-costs",
  file: "prisma/migrations/20261231090000_rental_transport_costs/migration.sql",
  name: "20261231090000_rental_transport_costs",
  sha256: "0d831823fae21d0332ecc1bca6ddbb190fb63b8f0e48bb2ce0bb5d8e1e8da917"
}, {
  id: "rental.20270101010000-cycle-bill-reschedule",
  file: "prisma/migrations/20270101010000_rental_cycle_bill_reschedule/migration.sql",
  name: "20270101010000_rental_cycle_bill_reschedule",
  sha256: "303d800da01c0eef57bbedf251c893d694b88c5a017826dac73c30502929e86b"
}, {
  id: "rental.20270101020000-claim-fund-links",
  file: "prisma/migrations/20270101020000_rental_claim_fund_links/migration.sql",
  name: "20270101020000_rental_claim_fund_links",
  sha256: "4c6bdaa60d980d5f977137a4571e6be32dfd0aee9d626973aac9bcfa09d11a4d"
}, {
  id: "rental.20270101030000-dispatch-notification-sources",
  file: "prisma/migrations/20270101030000_rental_dispatch_notification_sources/migration.sql",
  name: "20270101030000_rental_dispatch_notification_sources",
  sha256: "2ebbb6ba5a5f2a1f3c05868de30f8d9de7bf143ebc50a44257f22b13f797265f"
}, {
  id: "rental.20270102010000-case-fund-links",
  file: "prisma/migrations/20270102010000_rental_case_fund_links/migration.sql",
  name: "20270102010000_rental_case_fund_links",
  sha256: "3b6612a7f2be7f2bfcf2d9baaa6385c531fb15fc6402af9b1f450375914023a6"
}] as const;

export interface RentalMigrationArtifact {
  readonly id: string;
  readonly file: string;
  readonly sha256: string;
  readonly name: string;
  readonly bytes: Uint8Array;
}

export interface RentalDataRelease {
  readonly data: CoreDataContract;
  /** 包内原迁移目录名称，定位固定SQL；正式组合账名从deploymentMigrationNames读取。 */
  readonly migrationNames: readonly string[];
  readonly deploymentMigrationNames: readonly string[];
  readonly migrationSql: readonly string[];
}

export function readRentalPrismaSchema(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > 32 * 1024 * 1024
    || createHash("sha256").update(bytes).digest("hex") !== RENTAL_PRISMA_SCHEMA.sha256)
    throw new Error("Rental schema 原文与本版数据发行不一致");
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/** 所选数据版本及摘要来自固定发行，迁移顺序同时用于结构核验和原账读取。 */
export function createRentalDataRelease(input: {
  readonly version: CoreDataContract["version"];
  readonly readable: CoreDataContract["readable"];
  readonly migrations: readonly RentalMigrationArtifact[];
}): RentalDataRelease {
  const data = CoreDataContractSchema.parse({
    version: input.version,
    readable: input.readable,
    migrations: input.migrations.map(migration => ({
      id: migration.id,
      file: migration.file,
      sha256: migration.sha256
    }))
  });
  if (!data.migrations.length) throw new Error("Rental 数据发行缺少自有迁移");

  const names = new Set<string>();
  const migrationSql = input.migrations.map((migration, index) => {
    const declared = data.migrations[index];
    const path = /^(?:prisma\/)?migrations\/([^/]+)\/migration\.sql$/.exec(declared.file);
    if (!declared.id.startsWith("rental."))
      throw new Error(`Rental 迁移 ${declared.id} 须属于 rental 命名空间`);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,254}$/.test(migration.name)
      || !path || path[1] !== migration.name || names.has(migration.name))
      throw new Error(`Rental 迁移 ${declared.file} 与原 Prisma 账名称未唯一对应`);
    names.add(migration.name);
    if (!(migration.bytes instanceof Uint8Array) || !migration.bytes.byteLength
      || migration.bytes.byteLength > 32 * 1024 * 1024)
      throw new Error(`Rental 迁移 ${declared.file} 原文须为 1 字节至 32 MiB`);

    // Prisma 校验原始字节，换行或编码的归一化也会改变已登记的迁移身份。
    if (createHash("sha256").update(migration.bytes).digest("hex") !== declared.sha256)
      throw new Error(`Rental 迁移 ${declared.file} 原文摘要变化`);
    const sql = new TextDecoder("utf-8", { fatal: true }).decode(migration.bytes);
    if (!sql.trim()) throw new Error(`Rental 迁移 ${declared.file} 原文为空`);
    return sql;
  });
  return { data, migrationNames: [...names],
    deploymentMigrationNames: data.migrations.map(migration => corePrismaMigrationName("rental", migration.id)),
    migrationSql };
}
