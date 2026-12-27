const paths = {
    cut: 'M9 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM8 8l13 13M8 16 21 3',
    copy: 'M9 9h12v12H9zM15 6V3H3v12h3',
    paste: 'M8 5H5v16h14V5h-3M8 3h8v4H8zM9 12h6M9 16h4',
    selectAll: 'M3 7V3h4M17 3h4v4M3 17v4h4M17 21h4v-4M8 8h8v8H8z',
    review: 'M2 12Q12-4 22 12 12 28 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
    refresh: 'M21 10a9 9 0 1 0-2 8M21 4v6h-6',
    folder: 'M3 5h7l2 3h9v12H3zM12 11v6M9 14h6',
    run: 'M6 3v18l15-9z',
    collapse: 'M6 3l6 6 6-6M6 21l6-6 6 6',
    expand: 'M6 9l6-6 6 6M6 15l6 6 6-6',
    rename: 'M4 16 17 3l4 4L8 20H4zM14 6l4 4',
    save: 'M4 3h13l4 4v14H4zM8 3v6h8V3M8 21v-7h9v7',
    ungroup: 'M3 3h7v7H3zM14 14h7v7h-7zM15 9l6-6h-5M21 3v5M9 15l-6 6h5M3 21v-5',
    delete: 'M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7',
    share: 'M4 7h16v13H4zM12 3v4M9 12v2M15 12v2M2 12h2M20 12h2',
    remove: 'M10 4H4v16h6M9 12h12m-5-5 5 5-5 5',
    join: 'M14 4h6v16h-6M3 12h12m-5-5 5 5-5 5',
    group: 'M4 4h16v16H4zM8 12h8M12 8v8',
    note: 'M4 3h16v12l-6 6H4zM14 21v-6h6M8 8h8M8 12h4',
    insert: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM17.5 14v7M14 17.5h7',
    library: 'M3 4h5v16H3zM11 4v16M15 5l4-1 3 15-4 1z'
};

const aliases = {
    'run-group': 'run', 'rename-group': 'rename', 'copy-group': 'copy', 'copy-note': 'copy',
    'save-group-blueprint': 'save', 'save-selection-blueprint': 'save',
    'delete-group-with-members': 'delete', 'delete-note': 'delete',
    'toggle-note-share-with-agent': 'share', 'create-note': 'note',
    'remove-note-from-group': 'remove', 'remove-nodes-from-group': 'remove',
    'add-note-to-group': 'join', 'add-nodes-to-group': 'join',
    'create-group-from-selection': 'group', 'create-empty-group': 'group',
    'insert-blueprint': 'insert', 'open-blueprint-library': 'library'
};

export function prependMenuIcon(item, action) {
    const path = paths[aliases[action] || action];
    item.insertAdjacentHTML('afterbegin', `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`);
}
