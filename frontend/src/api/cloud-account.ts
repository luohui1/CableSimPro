import { api, responseData } from "./client";
import type { components } from "./generated/schema";

export function cloudAccountStatus(signal?: AbortSignal) {
  return responseData(api.GET("/api/cloud-account", { signal }));
}

export function cloudAccountLogin(body: components["schemas"]["CloudLoginRequest"]) {
  return responseData(api.POST("/api/cloud-account/login", { body }));
}
