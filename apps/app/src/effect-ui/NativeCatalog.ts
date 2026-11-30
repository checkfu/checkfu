import { Component } from "@effect/ui"
import { Catalog } from "../pages/Catalog.ts"
import { catalogQueries } from "./catalog-queries.ts"

export const NativeCatalog = Catalog.pipe(Component.provide(catalogQueries()))
