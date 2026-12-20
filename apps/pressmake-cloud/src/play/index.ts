import { unavailable, type FeatureHandler, type FeatureServices } from "../feature-routes.js";

export const handlePlayApi: FeatureHandler = async ({ request }) => unavailable(request, 501);
export const handlePlayPortal: FeatureHandler = async ({ request }) => unavailable(request, 503);
export async function refreshPlayCatalog(_services: FeatureServices): Promise<void> {
  // No eligible releases until the distribution lane supplies the catalog.
}
