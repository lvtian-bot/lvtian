Pod::Spec.new do |s|
  s.name = 'LvtianScrollEdge'
  s.version = '0.1.0'
  s.summary = '绿天列表顶部的渐进背景虚化'
  s.homepage = 'https://github.com/lvtian-bot/lvtian'
  s.author = 'Lvtian'
  s.license = { :type => 'MIT' }
  s.source = { :git => s.homepage + '.git' }
  s.platform = :ios, '16.4'
  s.swift_version = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
end
