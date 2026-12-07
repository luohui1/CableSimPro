import { api, responseData } from "./client";
import type { components } from "./generated/schema";

export function cloudAccountStatus(signal?: AbortSignal, refresh = false) {
  return responseData(api.GET("/api/cloud-account", { params: { query: { refresh } }, signal }));
}

export function cloudAccountLogin(body: components["schemas"]["CloudLoginRequest"]) {
  return responseData(api.POST("/api/cloud-account/login", { body }));
}

export function cloudAccountLogout() {
  return responseData(api.POST("/api/cloud-account/logout", {}));
}
