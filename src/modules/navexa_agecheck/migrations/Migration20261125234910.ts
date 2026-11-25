import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261125234910 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`create table if not exists "navexa_agecheck_cart_check" ("id" text not null, "cart_id" text not null, "ship_to_hash" text not null, "verification_id" text null, "status" text check ("status" in ('none', 'pending', 'passed', 'failed')) not null default 'none', "pass_class" text null, "livemode" boolean null, "start_count" integer not null default 0, "passed_at" timestamptz null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "navexa_agecheck_cart_check_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_navexa_agecheck_cart_check_cart_id" ON "navexa_agecheck_cart_check" ("cart_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_navexa_agecheck_cart_check_deleted_at" ON "navexa_agecheck_cart_check" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_navexa_agecheck_cart_check_cart_ship_to" ON "navexa_agecheck_cart_check" ("cart_id", "ship_to_hash") WHERE deleted_at IS NULL;`);

    this.addSql(`create table if not exists "navexa_agecheck_setting" ("id" text not null, "key" text not null, "value" text not null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "navexa_agecheck_setting_pkey" primary key ("id"));`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_navexa_agecheck_setting_key" ON "navexa_agecheck_setting" ("key") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_navexa_agecheck_setting_deleted_at" ON "navexa_agecheck_setting" ("deleted_at") WHERE deleted_at IS NULL;`);

    // When the plugin was installed: orders created before it are left alone (no fulfilment block,
    // no release run), so installing the plugin never holds a store's existing open orders.
    this.addSql(`insert into "navexa_agecheck_setting" ("id", "key", "value") values ('acst_installed_at', 'installed_at', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) on conflict do nothing;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "navexa_agecheck_cart_check" cascade;`);

    this.addSql(`drop table if exists "navexa_agecheck_setting" cascade;`);
  }

}
