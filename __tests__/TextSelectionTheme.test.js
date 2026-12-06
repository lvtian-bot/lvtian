const { expo } = require('../app.config');
const { textInputColors } = require('../src/utils/theme');

it('Android 系统手柄与应用手柄共用主题蓝，保留原有主题和系统轮廓', async () => {
    const withColors = expo.plugins.find(plugin => plugin.name === 'withSelectionColors');
    const config = withColors(withColors({}));
    const parent = { name: 'AppTheme', parent: 'Theme.AppCompat.DayNight.NoActionBar' };
    const { modResults } = await config.mods.android.styles({
        modRequest: {},
        modResults: { resources: { style: [{ $: parent, item: [{ $: { name: 'existing' }, _: 'keep' }] }] } },
    });
    const [style] = modResults.resources.style;
    const values = Object.fromEntries(style.item.map(item => [item.$.name, item._]));
    expect(style.$).toEqual(parent);
    expect(style.item).toHaveLength(Object.keys(values).length);
    expect(values).toEqual({
        existing: 'keep',
        colorAccent: textInputColors.selectionHandleColor,
        'android:colorAccent': textInputColors.selectionHandleColor,
        colorControlActivated: textInputColors.selectionHandleColor,
        'android:colorControlActivated': textInputColors.selectionHandleColor,
        'android:textColorHighlight': '#66' + textInputColors.selectionColor.slice(1),
    });
});
