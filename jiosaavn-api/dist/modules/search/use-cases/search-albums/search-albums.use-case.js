import { Endpoints } from '#common/constants';
import { useFetch } from '#common/helpers';
import { createSearchAlbumPayload } from '#modules/search/helpers';
export class SearchAlbumsUseCase {
    constructor() { }
    async execute({ query, limit, page }) {
        const { data } = await useFetch({
            endpoint: Endpoints.search.albums,
            params: {
                q: query,
                p: page,
                n: limit
            }
        });
        return createSearchAlbumPayload(data);
    }
}
