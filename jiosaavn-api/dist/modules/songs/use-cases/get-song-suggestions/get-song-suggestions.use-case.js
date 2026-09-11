import { Endpoints } from '#common/constants';
import { ApiContextEnum } from '#common/enums';
import { useFetch } from '#common/helpers';
import { createSongPayload } from '#modules/songs/helpers';
import { CreateSongStationUseCase } from '#modules/songs/use-cases';
import { HTTPException } from 'hono/http-exception';
export class GetSongSuggestionsUseCase {
    createSongStation;
    constructor() {
        this.createSongStation = new CreateSongStationUseCase();
    }
    async execute({ songId, limit }) {
        const stationId = await this.createSongStation.execute(songId);
        const { data, ok } = await useFetch({
            endpoint: Endpoints.songs.suggestions,
            params: {
                stationid: stationId,
                k: limit
            },
            context: ApiContextEnum.ANDROID
        });
        if (!data || !ok) {
            throw new HTTPException(404, { message: `no suggestions found for the given song` });
        }
        const { stationid, ...suggestions } = data;
        return (Object.values(suggestions)
            .map((element) => element && createSongPayload(element.song))
            .filter(Boolean)
            .slice(0, limit) || []);
    }
}
