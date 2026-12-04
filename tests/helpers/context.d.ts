import "vitest";

declare module "vitest" {
  export interface ProvidedContext {
    /** Connection string to the `postgres` database of the test cluster. */
    pgAdminUrl: string;
  }
}
