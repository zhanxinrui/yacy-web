// src/search/RankingProfiles.js
// YaCy ranking profile definitions. Equivalent to net.yacy.search.ranking.RankingProfile
// We provide presets that the user can select.

export const RANKING_PROFILES = {
    'default': {
        name: 'default',
        description: 'Default balanced ranking',
        titleBoost: 3.0,
        urlBoost: 1.0,
        snippetBoost: 1.0,
        freshnessBoost: 1.0,
        inboundLinkBoost: 0.05,
        hostDiversity: true,
        exactMatchBoost: 2.0
    },
    'verbatim': {
        name: 'verbatim',
        description: 'Exact match priority',
        titleBoost: 5.0,
        urlBoost: 3.0,
        snippetBoost: 1.0,
        freshnessBoost: 0.5,
        inboundLinkBoost: 0.02,
        hostDiversity: false,
        exactMatchBoost: 5.0
    },
    'date': {
        name: 'date',
        description: 'Most recent first',
        titleBoost: 2.0,
        urlBoost: 1.0,
        snippetBoost: 1.0,
        freshnessBoost: 5.0,
        inboundLinkBoost: 0.02,
        hostDiversity: true,
        exactMatchBoost: 1.0
    },
    'popularity': {
        name: 'popularity',
        description: 'Popular pages first',
        titleBoost: 3.0,
        urlBoost: 1.0,
        snippetBoost: 1.0,
        freshnessBoost: 0.5,
        inboundLinkBoost: 1.0,
        hostDiversity: true,
        exactMatchBoost: 1.0
    },
    'hostaggressive': {
        name: 'hostaggressive',
        description: 'Multiple results from same host',
        titleBoost: 3.0,
        urlBoost: 1.0,
        snippetBoost: 1.0,
        freshnessBoost: 1.0,
        inboundLinkBoost: 0.05,
        hostDiversity: false,
        exactMatchBoost: 2.0
    }
};

export function getProfile(name) {
    return RANKING_PROFILES[name] || RANKING_PROFILES.default;
}
