import { Endpoints } from '#common/constants';
import { useFetch } from '#common/helpers';
import { createArtistMapPayload } from '#modules/artists/helpers';
import { HTTPException } from 'hono/http-exception';
export class SearchArtistsUseCase {
    constructor() { }
    async execute({ query, limit, page }) {
        const { data } = await useFetch({
            endpoint: Endpoints.search.artists,
            params: {
                q: query,
                p: page,
                n: limit
            }
        });
        if (!data)
            throw new HTTPException(404, { message: 'artist not found' });
        return {
            total: data.total,
            start: data.start,
            results: data.results?.map(createArtistMapPayload).slice(0, limit) || []
        };
    }
}
