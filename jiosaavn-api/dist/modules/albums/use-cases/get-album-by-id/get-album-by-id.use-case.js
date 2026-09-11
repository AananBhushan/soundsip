import { Endpoints } from '#common/constants';
import { useFetch } from '#common/helpers';
import { createAlbumPayload } from '#modules/albums/helpers';
import { HTTPException } from 'hono/http-exception';
export class GetAlbumByIdUseCase {
    constructor() { }
    async execute(id) {
        const { data } = await useFetch({
            endpoint: Endpoints.albums.id,
            params: { albumid: id }
        });
        if (!data)
            throw new HTTPException(404, { message: 'album not found' });
        return createAlbumPayload(data);
    }
}
