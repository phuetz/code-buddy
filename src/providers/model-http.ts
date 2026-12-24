import axios, { type AxiosRequestConfig } from 'axios';
import { checkRequestAddress } from './model-egress.js';

function options(url: string, config?: AxiosRequestConfig): AxiosRequestConfig {
  checkRequestAddress(url);
  return { ...config, maxRedirects: 0, proxy: false };
}

export const modelHttp: Pick<typeof axios, 'get' | 'post'> = {
  get(url: string, config?: AxiosRequestConfig) {
    return axios.get(url, options(url, config));
  },
  post(url: string, data?: unknown, config?: AxiosRequestConfig) {
    return axios.post(url, data, options(url, config));
  },
};
