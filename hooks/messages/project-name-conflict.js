"use strict";

// The person's strings of `hooks/project-name-conflict.js`. `unavailable` is for who may not see the
// other project: it never says that there is one.

module.exports = {
    en: {
        useOther: 'Khala: nothing from this session will be saved. The project "{project}" differs from "{use}" only in letter case. To save to it, set KHALA_PROJECT={use} and open a new session.',
        unavailable: 'Khala: nothing from this session will be saved. The project name "{project}" is not available. Set KHALA_PROJECT to another name, or ask an organization admin, and open a new session.',
    },
    "pt-BR": {
        useOther: 'Khala: nada desta sessão será gravado. O projeto "{project}" difere de "{use}" só nas maiúsculas. Para gravar nele, defina KHALA_PROJECT={use} e abra uma sessão nova.',
        unavailable: 'Khala: nada desta sessão será gravado. O nome de projeto "{project}" não está disponível. Defina KHALA_PROJECT com outro nome, ou fale com um admin da organização, e abra uma sessão nova.',
    },
    es: {
        useOther: 'Khala: nada de esta sesión se guardará. El proyecto "{project}" difiere de "{use}" solo en las mayúsculas. Para guardar en él, define KHALA_PROJECT={use} y abre una sesión nueva.',
        unavailable: 'Khala: nada de esta sesión se guardará. El nombre de proyecto "{project}" no está disponible. Define KHALA_PROJECT con otro nombre, o habla con un admin de la organización, y abre una sesión nueva.',
    },
};
