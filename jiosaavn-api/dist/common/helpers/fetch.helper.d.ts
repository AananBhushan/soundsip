import { type Endpoints } from '#common/constants';
import type { ApiContextEnum } from '#common/enums';
type EndpointValue = (typeof Endpoints)[keyof typeof Endpoints];
interface FetchParams {
    endpoint: EndpointValue;
    params: Record<string, string | number>;
    context?: ApiContextEnum;
}
interface FetchResponse<T> {
    data: T;
    ok: Response['ok'];
}
export declare const useFetch: <T>({ endpoint, params, context }: FetchParams) => Promise<FetchResponse<T>>;
export {};
