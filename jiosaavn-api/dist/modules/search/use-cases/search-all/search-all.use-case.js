import { Endpoints } from '#common/constants';
import { useFetch } from '#common/helpers';
import { createSearchPayload } from '#modules/search/helpers';
import { HTTPException } from 'hono/http-exception';
export class SearchAllUseCase {
    async execute(query) {
        const { data } = await useFetch({
            endpoint: Endpoints.search.all,
            params: { query }
        });
        if (!data)
            throw new HTTPException(404, { message: `no results found for ${query}` });
        return createSearchPayload(data);
    }
}
