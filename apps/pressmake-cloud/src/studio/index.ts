import { unavailable, type FeatureHandler, type PreviewHandler } from "../feature-routes.js";

export const handleStudioApi: FeatureHandler = async ({ request }) => unavailable(request, 501);
export const handleCreatePortal: FeatureHandler = async ({ request }) => unavailable(request, 503);
export const handleStudioPreview: PreviewHandler = async ({ request }) => unavailable(request, 503);
