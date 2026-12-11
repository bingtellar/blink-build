import axios from 'axios';
import { API_BASE } from '../config/stellar';

// =================================================================
// 👤 PIPELINE 1: STANDARD USER API
// =================================================================
export const api = axios.create({
  baseURL: API_BASE,
  withCredentials: true,
});

api.interceptors.request.use((config) => {
  const userToken = localStorage.getItem('bingtellar_auth_token');
  if (userToken) {
    config.headers.Authorization = `Bearer ${userToken}`;
  }
  return config;
}, (error) => Promise.reject(error));

api.interceptors.response.use(
  (response) => response,
  (error) => {
    if (error.response && error.response.status === 401) {
      console.warn("[Security] User session expired. Enforcing logout.");
      localStorage.removeItem("bingtellar_user");
      localStorage.removeItem("bingtellar_auth_token");
      window.location.href = '/login';
    }
    return Promise.reject(error);
  }
);

// =================================================================
// 🛡️ PIPELINE 2: ADMIN COMMAND CENTER API
// =================================================================
export const adminApi = axios.create({
  baseURL: API_BASE,
  withCredentials: true,
});

adminApi.interceptors.request.use((config) => {
  const adminToken = localStorage.getItem('bingtellar_admin_token');
  if (adminToken) {
    config.headers.Authorization = `Bearer ${adminToken}`;
  }
  return config;
}, (error) => Promise.reject(error));

adminApi.interceptors.response.use(
  (response) => response,
  (error) => {
    if (error.response && (error.response.status === 401 || error.response.status === 403)) {
      console.warn("🚨 [Security] Admin clearance revoked or expired. Purging session.");
      localStorage.removeItem('bingtellar_admin_session');
      localStorage.removeItem('bingtellar_admin_token');
      window.location.href = '/admin';
    }
    return Promise.reject(error);
  }
);