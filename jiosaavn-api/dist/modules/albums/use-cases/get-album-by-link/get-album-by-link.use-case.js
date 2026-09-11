import { Endpoints } from '#common/constants';
import { useFetch } from '#common/helpers';
import { createAlbumPayload } from '#modules/albums/helpers';
import { HTTPException } from 'hono/http-exception';
export class GetAlbumByLinkUseCase {
    constructor() { }
    async execute(token) {
        const { data } = await useFetch({
            endpoint: Endpoints.albums.link,
            params: {
                token,
                type: 'album'
            }
        });
        if (!data)
            throw new HTTPException(404, { message: 'album not found' });
        return createAlbumPayload(data);
    }
}
