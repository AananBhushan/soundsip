import { GetPlaylistByIdUseCase, GetPlaylistByLinkUseCase } from '#modules/playlists/use-cases';
export class PlaylistService {
    getPlaylistByIdUseCase;
    getPlaylistByLinkUseCase;
    constructor() {
        this.getPlaylistByIdUseCase = new GetPlaylistByIdUseCase();
        this.getPlaylistByLinkUseCase = new GetPlaylistByLinkUseCase();
    }
    getPlaylistById = (args) => {
        return this.getPlaylistByIdUseCase.execute(args);
    };
    getPlaylistByLink = (args) => {
        return this.getPlaylistByLinkUseCase.execute(args);
    };
}
