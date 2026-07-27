// Display formatter for a matched song, shared across the report and mobile
// submission-summary paths. Pure — no dependencies.
export const formatMatchedSong = (song) => {
    if (!song?.title) {
        return null;
    }

    return song.artist
        ? `${song.title} - ${song.artist}`
        : song.title;
};
