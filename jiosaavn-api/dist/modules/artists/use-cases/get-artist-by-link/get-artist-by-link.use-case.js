import { Endpoints } from '#common/constants';
import { useFetch } from '#common/helpers';
import { createArtistPayload } from '#modules/artists/helpers';
import { HTTPException } from 'hono/http-exception';
export class GetArtistByLinkUseCase {
    constructor() { }
    async execute({ token, page, songCount, albumCount, sortBy, sortOrder }) {
        const { data } = await useFetch({
            endpoint: Endpoints.artists.link,
            params: {
                token,
                n_song: songCount,
                n_album: albumCount,
                page,
                sort_order: sortOrder,
                category: sortBy,
                type: 'artist'
            }
        });
        if (!data)
            throw new HTTPException(404, { message: 'artist not found' });
        return createArtistPayload(data);
    }
}
