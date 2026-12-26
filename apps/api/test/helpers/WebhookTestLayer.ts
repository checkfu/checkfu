import * as Digest from "effect/crypto/Digest"
import * as Mac from "effect/crypto/Mac"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Layer from "effect/Layer"
import { makeAuditStoreMemory } from "../../src/Audit/AuditStore.ts"
import type { AuditStore } from "../../src/Audit/AuditStore.ts"
import { TokenSigningTest } from "../../src/Session/TokenSigning.ts"
import { makeTenantClientMemory } from "../../src/Tenant/TenantClientMemory.ts"
import type { TenantClient } from "../../src/Tenant/TenantClient.ts"
import { makeWebhookDeliveryStoreMemory } from "../../src/Webhooks/WebhookDeliveryStoreMemory.ts"
import type { MemoryWebhookDeliveryOptions } from "../../src/Webhooks/WebhookDeliveryStoreMemory.ts"
import { WebhookSigningMasterKeyTest } from "../../src/Webhooks/WebhookSigning.ts"

export const makeWebhooksTestSupport = (
	tenantClientLayer?: Layer.Layer<TenantClient>,
	options: MemoryWebhookDeliveryOptions = {},
	auditLayer: Layer.Layer<AuditStore> = makeAuditStoreMemory().layer,
) => {
	const ownTenantClient = tenantClientLayer === undefined ? makeTenantClientMemory() : undefined
	const tenantsLayer = tenantClientLayer ?? ownTenantClient?.layer ?? makeTenantClientMemory().layer
	const macLayer = Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))
	const deliveries = makeWebhookDeliveryStoreMemory(options)
	const deliveriesLayer = deliveries.layer.pipe(
		Layer.provide(tenantsLayer),
		Layer.provide(WebhookSigningMasterKeyTest),
		Layer.provide(macLayer),
		Layer.provide([auditLayer, Digest.layerWebCrypto, SecureRandom.layerWebCrypto]),
	)
	const layer = Layer.mergeAll(
		tenantsLayer,
		deliveriesLayer,
		WebhookSigningMasterKeyTest,
		TokenSigningTest,
		macLayer,
	)
	return { layer, tenantsLayer, tenantClient: ownTenantClient, deliveriesLayer, deliveries }
}
