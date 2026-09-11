import { Endpoints } from '#common/constants';
import { useFetch } from '#common/helpers';
import { createSearchPlaylistPayload } from '#modules/search/helpers';
import { HTTPException } from 'hono/http-exception';
export class SearchPlaylistsUseCase {
    constructor() { }
    async execute({ query, limit, page }) {
        const { data } = await useFetch({
            endpoint: Endpoints.search.playlists,
            params: {
                q: query,
                p: page,
                n: limit
            }
        });
        if (!data)
            throw new HTTPException(404, { message: 'playlist not found' });
        return createSearchPlaylistPayload(data);
    }
}
